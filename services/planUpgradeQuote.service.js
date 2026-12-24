
"use strict";

/*
 * TOOLS HUB — PLAN UPGRADE QUOTE SERVICE
 *
 * Chức năng:
 * - Tính giá trị PRO còn lại khi nâng cấp PRO lên VIP.
 * - Dùng chung cho Bank, Credits và PayPal.
 * - Kết hợp lịch sử PRO thanh toán bằng Bank, Credits và PayPal.
 * - Tính theo số tiền thực trả và thời gian còn lại.
 * - Phát hiện lịch sử giao dịch bị thiếu hoặc trùng lặp.
 *
 * Quan hệ:
 * - payments: lịch sử PRO thanh toán bằng Bank và PayPal.
 * - user_plan_exchanges: lịch sử PRO thanh toán bằng Credits.
 * - users: trạng thái và thời hạn PRO hiện tại.
 *
 * Cách dùng:
 * - Gọi bên trong transaction của route.
 * - Caller cần khóa dòng users trước khi gọi service.
 */

const DATE_FORMAT = "%Y-%m-%d %H:%i:%s.%f";
const MATCH_TOLERANCE_MS = 2000;
const DATABASE_TIMEZONE_OFFSET = "+07:00";

/* Chuyển số tiền VND sang BigInt, chỉ chấp nhận số nguyên VND. */
function parseVnd(value, fieldName = "amount") {
    if (typeof value === "bigint") {
        if (value < 0n) {
            throw new Error("INVALID_" + fieldName.toUpperCase());
        }

        return value;
    }

    const text = String(value ?? "").trim();

    if (!/^\d+(?:\.00?)?$/.test(text)) {
        throw new Error("INVALID_" + fieldName.toUpperCase());
    }

    const integerPart = text.split(".")[0];

    return BigInt(integerPart);
}

/* Chuyển ngày MySQL DATE_FORMAT thành timestamp theo múi giờ Database. */
function parseDatabaseDate(value) {
    if (!value) return null;

    const text = String(value).trim();

    if (!text) return null;

    const normalized = text.replace(" ", "T");

    // Giữ nguyên timezone nếu dữ liệu đã có timezone.
    const hasTimezone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(normalized);

    const dateText = hasTimezone
        ? normalized
        : normalized + DATABASE_TIMEZONE_OFFSET;

    const timestamp = Date.parse(dateText);

    return Number.isFinite(timestamp) ? timestamp : null;
}

/* Kiểm tra chu kỳ đăng ký. */
function validateCycle(cycle) {
    if (cycle !== "month" && cycle !== "year") {
        throw new Error("INVALID_PLAN_CYCLE");
    }

    return cycle;
}

/* Tính giá trị VND còn lại theo thời gian chưa sử dụng. */
function calculateRemainingValue({
    amount,
    startMs,
    expireMs,
    nowMs
}) {
    if (
        !Number.isFinite(startMs) ||
        !Number.isFinite(expireMs) ||
        expireMs <= startMs
    ) {
        return 0n;
    }

    if (nowMs >= expireMs) {
        return 0n;
    }

    const totalDuration = BigInt(expireMs - startMs);

    const remainingStart = Math.max(nowMs, startMs);
    const remainingDuration = BigInt(expireMs - remainingStart);

    if (remainingDuration <= 0n) {
        return 0n;
    }

    return (
        amount * remainingDuration
    ) / totalDuration;
}

/* Lấy thời gian hiện tại từ Database. */
async function getDatabaseNow(connection) {
    const [rows] = await connection.query(
        `
        SELECT DATE_FORMAT(NOW(3), ?) AS database_now
        `,
        [DATE_FORMAT]
    );

    const nowMs = parseDatabaseDate(rows?.[0]?.database_now);

    if (!Number.isFinite(nowMs)) {
        throw new Error("DATABASE_TIME_UNAVAILABLE");
    }

    return nowMs;
}

/* Lấy trạng thái PRO hiện tại của tài khoản. */
async function getCurrentProSubscription(
    connection,
    userId,
    cycle
) {
    const [rows] = await connection.query(
        `
        SELECT
            plan,
            cycle,
            DATE_FORMAT(expire_at, ?) AS expire_at
        FROM users
        WHERE id = ?
        LIMIT 1
        FOR UPDATE
        `,
        [DATE_FORMAT, userId]
    );

    const user = rows?.[0];

    if (!user) {
        throw new Error("USER_NOT_FOUND");
    }

    if (user.plan !== "pro") {
        throw new Error("USER_NOT_ON_PRO_PLAN");
    }

    if (user.cycle !== cycle) {
        throw new Error("PLAN_CYCLE_MISMATCH");
    }

    const expireMs = parseDatabaseDate(user.expire_at);

    if (!Number.isFinite(expireMs)) {
        throw new Error("INVALID_PRO_EXPIRY");
    }

    return {
        expireMs
    };
}

/* Lấy lịch sử PRO thanh toán bằng Bank. */
async function getBankProTransactions(
    connection,
    userId,
    cycle
) {
    const [rows] = await connection.query(
        `
        SELECT
            id,
            amount,
            DATE_FORMAT(plan_start_date, ?) AS start_at,
            DATE_FORMAT(expire_at, ?) AS expire_at,
            DATE_FORMAT(created_at, ?) AS created_at,
            JSON_UNQUOTE(
                JSON_EXTRACT(
                    CASE
                        WHEN JSON_VALID(plan_snapshot)
                        THEN plan_snapshot
                        ELSE NULL
                    END,
                    '$.type'
                )
            ) AS payment_type
        FROM payments
        WHERE user_id = ?
          AND plan = 'pro'
          AND method = 'bank'
          AND status = 'paid'
          AND approved_by_admin = 1
          AND cycle = ?
        ORDER BY plan_start_date ASC, id ASC
        `,
        [
            DATE_FORMAT,
            DATE_FORMAT,
            DATE_FORMAT,
            userId,
            cycle
        ]
    );

    return rows.map((row) => {
        const startMs = parseDatabaseDate(row.start_at);
        const expireMs = parseDatabaseDate(row.expire_at);
        const createdMs = parseDatabaseDate(row.created_at);
        const amount = parseVnd(row.amount, "bank_amount");

        const paymentType = String(
            row.payment_type || ""
        ).toLowerCase();

        return {
            source: "bank",
            id: row.id,
            amount,
            startMs,
            expireMs,
            createdMs,
            paymentType,

            // Purchase là điểm bắt đầu chuỗi PRO.
            isChainStart: paymentType === "purchase"
        };
    }).filter((item) => (
        Number.isFinite(item.startMs) &&
        Number.isFinite(item.expireMs) &&
        item.expireMs > item.startMs
    ));
}

/* Lấy lịch sử PRO thanh toán bằng PayPal đã xác minh. */
async function getPayPalProTransactions(
    connection,
    userId,
    cycle
) {
    const [rows] = await connection.query(
        `
        SELECT
            id,
            amount,
            DATE_FORMAT(plan_start_date, ?) AS start_at,
            DATE_FORMAT(expire_at, ?) AS expire_at,
            DATE_FORMAT(created_at, ?) AS created_at,
            JSON_UNQUOTE(
                JSON_EXTRACT(
                    CASE
                        WHEN JSON_VALID(plan_snapshot)
                        THEN plan_snapshot
                        ELSE NULL
                    END,
                    '$.type'
                )
            ) AS payment_type
        FROM payments
        WHERE user_id = ?
          AND plan = 'pro'
          AND method = 'paypal'
          AND status = 'paid'
          AND currency = 'USD'
          AND amount_usd IS NOT NULL
          AND amount_usd > 0
          AND exchange_rate IS NOT NULL
          AND exchange_rate > 0
          AND paypal_order_id IS NOT NULL
          AND paypal_capture_id IS NOT NULL
          AND verified_at IS NOT NULL
          AND cycle = ?
        ORDER BY plan_start_date ASC, id ASC
        `,
        [
            DATE_FORMAT,
            DATE_FORMAT,
            DATE_FORMAT,
            userId,
            cycle
        ]
    );

    return rows.map((row) => {
        const startMs = parseDatabaseDate(row.start_at);
        const expireMs = parseDatabaseDate(row.expire_at);
        const createdMs = parseDatabaseDate(row.created_at);
        const amount = parseVnd(row.amount, "paypal_amount");

        const paymentType = String(
            row.payment_type || ""
        ).toLowerCase();

        return {
            source: "paypal",
            id: row.id,
            amount,
            startMs,
            expireMs,
            createdMs,
            paymentType,

            // Purchase là điểm bắt đầu chuỗi PRO.
            isChainStart: paymentType === "purchase"
        };
    }).filter((item) => (
        Number.isFinite(item.startMs) &&
        Number.isFinite(item.expireMs) &&
        item.expireMs > item.startMs
    ));
}

/* Lấy lịch sử PRO thanh toán bằng Credits. */
async function getCreditsProTransactions(
    connection,
    userId,
    cycle
) {
    const [rows] = await connection.query(
        `
        SELECT
            id,
            previous_plan,
            DATE_FORMAT(previous_expire_at, ?) AS previous_expire_at,
            DATE_FORMAT(new_expire_at, ?) AS new_expire_at,
            credits_amount,
            DATE_FORMAT(created_at, ?) AS created_at
        FROM user_plan_exchanges
        WHERE user_id = ?
          AND new_plan = 'pro'
          AND new_cycle = ?
          AND status = 'completed'
        ORDER BY created_at ASC, id ASC
        `,
        [
            DATE_FORMAT,
            DATE_FORMAT,
            DATE_FORMAT,
            userId,
            cycle
        ]
    );

    return rows.map((row) => {
        const createdMs = parseDatabaseDate(row.created_at);

        const previousExpireMs = parseDatabaseDate(
            row.previous_expire_at
        );

        const expireMs = parseDatabaseDate(row.new_expire_at);

        /*
         * Nếu gia hạn PRO khi PRO cũ còn hạn:
         * chu kỳ mới bắt đầu tại thời điểm PRO cũ hết hạn.
         *
         * Nếu mua mới hoặc PRO cũ đã hết hạn:
         * chu kỳ mới bắt đầu tại thời điểm giao dịch.
         */
        const isRenewal = (
            row.previous_plan === "pro" &&
            Number.isFinite(previousExpireMs) &&
            Number.isFinite(createdMs) &&
            previousExpireMs > createdMs
        );

        const startMs = isRenewal
            ? previousExpireMs
            : createdMs;

        const amount = parseVnd(
            row.credits_amount,
            "credits_amount"
        );

        return {
            source: "credits",
            id: row.id,
            amount,
            startMs,
            expireMs,
            createdMs,

            previousPlan: row.previous_plan,

            // Giao dịch không phải gia hạn là điểm bắt đầu chuỗi.
            isChainStart: !isRenewal
        };
    }).filter((item) => (
        Number.isFinite(item.startMs) &&
        Number.isFinite(item.expireMs) &&
        item.expireMs > item.startMs
    ));
}

/*
 * Lần ngược chuỗi giao dịch từ expire_at hiện tại.
 *
 * - Purchase hoặc mua mới từ FREE là điểm bắt đầu chuỗi.
 * - Renewal phải nối được với giao dịch trước đó.
 * - Không tự bỏ qua lịch sử bị thiếu.
 * - Không chọn tùy tiện khi có nhiều giao dịch trùng mốc.
 */
function buildCurrentProChain(transactions, currentExpireMs) {
    const chain = [];
    const usedIds = new Set();

    let cursorMs = currentExpireMs;

    while (true) {
        const candidates = transactions.filter((item) => {
            const uniqueKey = `${item.source}:${item.id}`;

            return (
                !usedIds.has(uniqueKey) &&
                Math.abs(item.expireMs - cursorMs) <=
                    MATCH_TOLERANCE_MS
            );
        });

        if (candidates.length === 0) {
            if (chain.length === 0) {
                throw new Error("PRO_HISTORY_NOT_FOUND");
            }

            throw new Error("PRO_HISTORY_CHAIN_INCOMPLETE");
        }

        /*
         * Nhiều giao dịch cùng khớp một mốc hết hạn có thể
         * khiến PRO credit bị tính trùng.
         * Không tự chọn một giao dịch.
         */
        if (candidates.length > 1) {
            throw new Error("PRO_HISTORY_CHAIN_AMBIGUOUS");
        }

        const selected = candidates[0];
        const uniqueKey = `${selected.source}:${selected.id}`;

        usedIds.add(uniqueKey);
        chain.push(selected);

        cursorMs = selected.startMs;

        /*
         * Chỉ dừng khi đã tìm được giao dịch gốc.
         * Nếu là Renewal, bắt buộc tiếp tục lần ngược.
         */
        if (selected.isChainStart === true) {
            return chain;
        }
    }
}

/*
 * Tính báo giá nâng cấp PRO → VIP.
 *
 * Kết quả:
 * - vipPrice: giá VIP niêm yết.
 * - totalProCredit: tổng giá trị PRO còn lại.
 * - appliedProCredit: PRO credit thực tế được khấu trừ.
 * - amountDue: số tiền còn phải thanh toán.
 */
async function getPlanUpgradeQuote(
    connection,
    {
        userId,
        cycle,
        vipPrice
    }
) {
    if (!userId) {
        throw new Error("INVALID_USER_ID");
    }

    validateCycle(cycle);

    const vipPriceVnd = parseVnd(vipPrice, "vip_price");

    if (vipPriceVnd <= 0n) {
        throw new Error("INVALID_VIP_PRICE");
    }

    const nowMs = await getDatabaseNow(connection);

    const currentSubscription = await getCurrentProSubscription(
        connection,
        userId,
        cycle
    );

    if (currentSubscription.expireMs <= nowMs) {
        throw new Error("PRO_SUBSCRIPTION_EXPIRED");
    }

    const bankTransactions = await getBankProTransactions(
        connection,
        userId,
        cycle
    );

    const creditsTransactions = await getCreditsProTransactions(
        connection,
        userId,
        cycle
    );

    const paypalTransactions = await getPayPalProTransactions(
        connection,
        userId,
        cycle
    );

    const allTransactions = [
        ...bankTransactions,
        ...creditsTransactions,
        ...paypalTransactions
    ];

    const currentChain = buildCurrentProChain(
        allTransactions,
        currentSubscription.expireMs
    );

    let totalProCredit = 0n;

    const transactionDetails = currentChain.map((item) => {
        const remainingValue = calculateRemainingValue({
            amount: item.amount,
            startMs: item.startMs,
            expireMs: item.expireMs,
            nowMs
        });

        totalProCredit += remainingValue;

        return {
            source: item.source,
            id: item.id,
            amount: item.amount.toString(),
            startMs: item.startMs,
            expireMs: item.expireMs,
            remainingValue: remainingValue.toString()
        };
    });

    const appliedProCredit = (
        totalProCredit > vipPriceVnd
    )
        ? vipPriceVnd
        : totalProCredit;

    const amountDue = vipPriceVnd - appliedProCredit;

    return {
        userId,
        cycle,

        vipPrice: vipPriceVnd.toString(),

        totalProCredit: totalProCredit.toString(),

        appliedProCredit: appliedProCredit.toString(),

        amountDue: amountDue.toString(),

        currentExpireMs: currentSubscription.expireMs,

        calculatedAt: nowMs,

        transactions: transactionDetails
    };
}

module.exports = {
    getPlanUpgradeQuote
};
