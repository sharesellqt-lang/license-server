
"use strict";

const crypto = require("crypto");
const db = require("../db");
const rewardService = require("./rewards.ledger.service");

// 1 VND = 1 Credit.
// Nội bộ tính toán theo đơn vị 1/100 Credit.
const CREDIT_RATE = 1n;
const DECIMAL_SCALE = 100n;
const MAX_CREDITS_MINOR = 99999999999999999999n;

// =====================================================
// ID / DECIMAL HELPERS
// =====================================================

function positiveId(value, error = "INVALID_AFFILIATE_ORDER_ID") {
    if (
        value == null ||
        typeof value === "boolean" ||
        !/^[1-9]\d*$/.test(String(value).trim())
    ) {
        throw new Error(error);
    }

    const id = Number(value);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(error);
    }

    return id;
}

function parseDecimal(value, options = {}) {
    const {
        allowNegative = false,
        allowZero = true,
        error = "INVALID_AMOUNT"
    } = options;

    if (value == null || typeof value === "boolean") {
        throw new Error(error);
    }

    const normalized = String(value)
        .trim()
        .replace(/,/g, "");

    const pattern = allowNegative
        ? /^-?\d+(?:\.\d{1,2})?$/
        : /^\d+(?:\.\d{1,2})?$/;

    if (!pattern.test(normalized)) {
        throw new Error(error);
    }

    const negative = normalized.startsWith("-");
    const unsigned = negative
        ? normalized.slice(1)
        : normalized;

    const [integerPart, decimalPart = ""] = unsigned.split(".");

    let amount;

    try {
        amount =
            BigInt(integerPart) * DECIMAL_SCALE +
            BigInt((decimalPart + "00").slice(0, 2));
    } catch {
        throw new Error(error);
    }

    if (negative) {
        amount = -amount;
    }

    if (!allowZero && amount === 0n) {
        throw new Error(error);
    }

    if (
        amount > MAX_CREDITS_MINOR ||
        amount < -MAX_CREDITS_MINOR
    ) {
        throw new Error(error);
    }

    return amount;
}

function formatDecimal(value) {
    const amount = BigInt(value);
    const negative = amount < 0n;
    const absolute = negative ? -amount : amount;

    if (absolute > MAX_CREDITS_MINOR) {
        throw new Error("INVALID_AMOUNT");
    }

    const whole = absolute / DECIMAL_SCALE;
    const fraction = (absolute % DECIMAL_SCALE)
        .toString()
        .padStart(2, "0");

    return `${negative ? "-" : ""}${whole}.${fraction}`;
}

function parsePayout(value) {
    if (value == null || String(value).trim() === "") {
        return 0n;
    }

    const payout = parseDecimal(value, {
        allowNegative: false,
        allowZero: true,
        error: "INVALID_AFFILIATE_PAYOUT"
    });

    return payout * CREDIT_RATE;
}

function parseCommissionTotal(value) {
    if (value == null || String(value).trim() === "") {
        return 0n;
    }

    return parseDecimal(value, {
        allowNegative: true,
        allowZero: true,
        error: "INVALID_AFFILIATE_COMMISSION_TOTAL"
    });
}

// =====================================================
// HASH / IDEMPOTENCY
// =====================================================

function makeHash(data) {
    return crypto
        .createHash("sha256")
        .update(JSON.stringify(data))
        .digest("hex");
}

function makeIdempotencyKey(eventHash) {
    return `affiliate:${eventHash}`;
}

function normalizeStatus(value) {
    return String(value || "").trim().toLowerCase();
}

// =====================================================
// ORDER STATUS
// =====================================================

function isTerminallyRejectedOrder(order) {
    const rejectedStatuses = [
        "cancelled",
        "canceled",
        "returned",
        "refunded",
        "rejected",
        "invalid"
    ];

    return (
        rejectedStatuses.includes(normalizeStatus(order.order_status)) ||
        rejectedStatuses.includes(normalizeStatus(order.payment_status)) ||
        rejectedStatuses.includes(normalizeStatus(order.validity)) ||
        Boolean(order.returned_time)
    );
}

function isConfirmedOrder(order) {
    return (
        normalizeStatus(order.payment_status) === "paid" &&
        normalizeStatus(order.validity) === "valid" &&
        !isTerminallyRejectedOrder(order)
    );
}

// =====================================================
// ORDER DATA
// =====================================================

async function getOrderForCommission(conn, orderId) {
    const [rows] = await conn.execute(
        `SELECT
            o.*,
            c.user_id AS attributed_user_id,
            c.attribution_status AS click_attribution_status
         FROM affiliate_orders o
         LEFT JOIN affiliate_clicks c
            ON c.id = o.click_id
         WHERE o.id = ?
         LIMIT 1
         FOR UPDATE`,
        [orderId]
    );

    if (!rows.length) {
        throw new Error("AFFILIATE_ORDER_NOT_FOUND");
    }

    return rows[0];
}

// =====================================================
// COMMISSION TOTAL
// =====================================================

async function getCommissionTotal(conn, orderId) {
    const [rows] = await conn.execute(
        `SELECT
            COALESCE(SUM(
                CASE
                    WHEN event_type IN ('commission', 'adjustment')
                     AND status = 'confirmed'
                    THEN amount

                    WHEN event_type = 'reversal'
                     AND status = 'confirmed'
                    THEN -amount

                    ELSE 0
                END
            ), 0.00) AS total
         FROM affiliate_commissions
         WHERE order_id = ?`,
        [orderId]
    );

    return parseCommissionTotal(rows[0]?.total);
}

// =====================================================
// CHECK OUTSTANDING RECOVERY
// =====================================================

async function hasOutstandingRecovery(conn, orderId) {
    const [rows] = await conn.execute(
        `SELECT id
         FROM affiliate_credit_recoveries
         WHERE order_id = ?
           AND status IN ('pending', 'partial')
           AND recovered_amount < amount
         LIMIT 1`,
        [orderId]
    );

    return rows.length > 0;
}

// =====================================================
// COMMISSION EVENT
// =====================================================

async function createCommissionEvent(conn, data) {
    const amountText = formatDecimal(data.amount);

    const eventHash = makeHash({
        networkId: String(data.networkId),
        orderId: String(data.orderId),
        eventType: data.eventType,
        amount: amountText,
        sourceVersion: data.sourceVersion
    });

    const [existing] = await conn.execute(
        `SELECT id, reward_transaction_id
         FROM affiliate_commissions
         WHERE network_id = ?
           AND source_record_hash = ?
         LIMIT 1
         FOR UPDATE`,
        [data.networkId, eventHash]
    );

    if (existing.length) {
        return {
            duplicate: true,
            commissionId: String(existing[0].id),
            rewardTransactionId: existing[0].reward_transaction_id,
            eventHash
        };
    }

    const [result] = await conn.execute(
        `INSERT INTO affiliate_commissions (
            network_id,
            order_id,
            event_type,
            amount,
            currency,
            status,
            source_record_hash
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        [
            data.networkId,
            data.orderId,
            data.eventType,
            amountText,
            data.currency || "VND",
            eventHash
        ]
    );

    return {
        duplicate: false,
        commissionId: String(result.insertId),
        eventHash
    };
}

// =====================================================
// CREATE RECOVERY AND COLLECT AVAILABLE CREDITS
// =====================================================

async function createAndCollectRecovery(conn, data) {
    const userId = positiveId(data.userId, "INVALID_USER_ID");
    const amount = BigInt(data.amount);

    if (amount <= 0n || amount > MAX_CREDITS_MINOR) {
        throw new Error("INVALID_RECOVERY_AMOUNT");
    }

    // Lock wallet trước recovery để thống nhất thứ tự khóa.
    await conn.execute(
        `INSERT IGNORE INTO reward_wallets (user_id)
         VALUES (?)`,
        [userId]
    );

    const [walletRows] = await conn.execute(
        `SELECT id, user_id, balance, status
         FROM reward_wallets
         WHERE user_id = ?
         LIMIT 1
         FOR UPDATE`,
        [userId]
    );

    if (!walletRows.length) {
        throw new Error("WALLET_NOT_FOUND");
    }

    const wallet = walletRows[0];

    if (wallet.status !== "active") {
        throw new Error("WALLET_LOCKED");
    }

    // Tìm recovery theo commission.
    const [recoveryRows] = await conn.execute(
        `SELECT *
         FROM affiliate_credit_recoveries
         WHERE commission_id = ?
         LIMIT 1
         FOR UPDATE`,
        [data.commissionId]
    );

    let recovery;

    if (recoveryRows.length) {
        recovery = recoveryRows[0];

        if (
            Number(recovery.user_id) !== userId ||
            String(recovery.order_id) !== String(data.orderId)
        ) {
            throw new Error("AFFILIATE_RECOVERY_CONFLICT");
        }

        const recovered = parseDecimal(
            recovery.recovered_amount,
            {
                error: "INVALID_RECOVERY_AMOUNT"
            }
        );

        if (amount < recovered) {
            throw new Error(
                "AFFILIATE_RECOVERY_AMOUNT_BELOW_RECOVERED"
            );
        }

        const status = amount === recovered
            ? "recovered"
            : recovered > 0n
                ? "partial"
                : "pending";

        await conn.execute(
            `UPDATE affiliate_credit_recoveries
             SET amount = ?,
                 status = ?
             WHERE id = ?`,
            [
                formatDecimal(amount),
                status,
                recovery.id
            ]
        );

        recovery.amount = formatDecimal(amount);
        recovery.status = status;
    } else {
        const [insertResult] = await conn.execute(
            `INSERT INTO affiliate_credit_recoveries (
                user_id,
                order_id,
                commission_id,
                amount,
                recovered_amount,
                status
            ) VALUES (?, ?, ?, ?, '0.00', 'pending')`,
            [
                userId,
                data.orderId,
                data.commissionId,
                formatDecimal(amount)
            ]
        );

        recovery = {
            id: insertResult.insertId,
            user_id: userId,
            order_id: data.orderId,
            commission_id: data.commissionId,
            amount: formatDecimal(amount),
            recovered_amount: "0.00",
            status: "pending"
        };
    }

    const recoveredBefore = parseDecimal(
        recovery.recovered_amount,
        {
            error: "INVALID_RECOVERY_AMOUNT"
        }
    );

    const remaining = amount - recoveredBefore;

    if (remaining <= 0n) {
        return {
            recoveryId: String(recovery.id),
            amount: formatDecimal(amount),
            recoveredAmount: formatDecimal(recoveredBefore),
            remainingAmount: "0.00",
            status: "recovered",
            rewardTransactionId: null
        };
    }

    const balance = parseDecimal(wallet.balance, {
        error: "INVALID_WALLET_BALANCE"
    });

    const collectAmount = balance < remaining
        ? balance
        : remaining;

    if (collectAmount <= 0n) {
        return {
            recoveryId: String(recovery.id),
            amount: formatDecimal(amount),
            recoveredAmount: formatDecimal(recoveredBefore),
            remainingAmount: formatDecimal(remaining),
            status: recovery.status,
            rewardTransactionId: null
        };
    }

    const recoveredAfter = recoveredBefore + collectAmount;

    const idempotencyKey =
        `affiliate:recovery:${recovery.id}:${formatDecimal(recoveredAfter)}`;

    const rewardResult = await rewardService.reverseCreditWithConnection(
        conn,
        {
            userId,
            amount: formatDecimal(collectAmount),
            idempotencyKey,
            referenceType: "affiliate_credit_recovery",
            referenceId: String(recovery.id),
            description: "Thu hồi Credits hoa hồng Affiliate",
            metadata: {
                orderId: String(data.orderId),
                commissionId: String(data.commissionId),
                recoveryId: String(recovery.id)
            }
        }
    );

    const status = recoveredAfter >= amount
        ? "recovered"
        : "partial";

    await conn.execute(
        `UPDATE affiliate_credit_recoveries
         SET recovered_amount = ?,
             status = ?
         WHERE id = ?`,
        [
            formatDecimal(recoveredAfter),
            status,
            recovery.id
        ]
    );

    return {
        recoveryId: String(recovery.id),
        amount: formatDecimal(amount),
        recoveredAmount: formatDecimal(recoveredAfter),
        remainingAmount: formatDecimal(amount - recoveredAfter),
        status,
        rewardTransactionId: rewardResult.transactionId
    };
}

// =====================================================
// PROCESS ORDER COMMISSION
// =====================================================

async function processOrderCommission(orderId) {
    orderId = positiveId(orderId);

    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        const order = await getOrderForCommission(conn, orderId);

        if (isConfirmedOrder(order)) {
            await assertOrderSettlementConfirmed(conn, order);
        }

        if (
            !order.click_id ||
            !order.attributed_user_id ||
            order.attribution_status !== "verified"
        ) {
            throw new Error("AFFILIATE_ORDER_NOT_ATTRIBUTED");
        }

        if (
            String(order.currency || "").trim().toUpperCase() !== "VND"
        ) {
            throw new Error("UNSUPPORTED_AFFILIATE_CURRENCY");
        }

        const currentTotal = await getCommissionTotal(conn, order.id);

        if (currentTotal < 0n) {
            throw new Error("INVALID_AFFILIATE_COMMISSION_TOTAL");
        }

        let targetAmount = 0n;

        if (isTerminallyRejectedOrder(order)) {
            targetAmount = 0n;
        } else if (isConfirmedOrder(order)) {
            targetAmount = parsePayout(order.payout);
        } else {
            throw new Error("AFFILIATE_COMMISSION_NOT_CONFIRMED");
        }

        const difference = targetAmount - currentTotal;

        
if (difference === 0n) {
    const [existingCommissionRows] = await conn.execute(
        `SELECT
            id,
            reward_transaction_id
         FROM affiliate_commissions
         WHERE order_id = ?
           AND status = 'confirmed'
           AND event_type IN ('commission', 'adjustment')
           AND reward_transaction_id IS NOT NULL
         ORDER BY id DESC
         LIMIT 1`,
        [order.id]
    );

    const existingCommission = existingCommissionRows[0] || null;

    await conn.commit();

    return {
        success: true,
        duplicate: true,
        message: "Hoa hồng đã được xử lý",
        commissionId: existingCommission
            ? String(existingCommission.id)
            : null,
        rewardTransactionId: existingCommission
            ? String(existingCommission.reward_transaction_id)
            : null,
        totalCredits: formatDecimal(currentTotal)
    };
}

        // Không cộng lại hoa hồng nếu còn khoản thu hồi cũ.
        if (
            difference > 0n &&
            await hasOutstandingRecovery(conn, order.id)
        ) {
            throw new Error(
                "AFFILIATE_RECOVERY_RECONCILIATION_REQUIRED"
            );
        }

        const eventType = difference > 0n
            ? (currentTotal === 0n ? "commission" : "adjustment")
            : "reversal";

        const amount = difference > 0n
            ? difference
            : -difference;

        const event = await createCommissionEvent(conn, {
            networkId: order.network_id,
            orderId: order.id,
            eventType,
            amount,
            currency: order.currency,
            sourceVersion: {
                payout: String(order.payout ?? "0"),
                paymentStatus: order.payment_status,
                validity: order.validity,
                orderStatus: order.order_status,
                returnedTime: order.returned_time || null,
                updatedAt: order.updated_at || null
            }
        });

        if (event.duplicate) {
            throw new Error("AFFILIATE_COMMISSION_EVENT_DUPLICATE");
        }

        const commissionId = event.commissionId;
        const idempotencyKey = makeIdempotencyKey(event.eventHash);

        let rewardTransactionId = null;
        let recoveryResult = null;

        if (difference > 0n) {
            const rewardResult =
                await rewardService.creditWalletWithConnection(
                    conn,
                    {
                        userId: order.attributed_user_id,
                        amount: formatDecimal(amount),
                        source: "affiliate",
                        idempotencyKey,
                        referenceType: "affiliate_commission",
                        referenceId: commissionId,
                        description: "Credits hoa hồng Affiliate",
                        metadata: {
                            orderId: String(order.id),
                            commissionId,
                            eventType,
                            currency: order.currency,
                            payout: formatDecimal(targetAmount)
                        }
                    }
                );

            if (!rewardResult || !rewardResult.transactionId) {
                throw new Error(
                    "AFFILIATE_REWARD_TRANSACTION_FAILED"
                );
            }

            rewardTransactionId = rewardResult.transactionId;
        } else {
            recoveryResult = await createAndCollectRecovery(conn, {
                userId: order.attributed_user_id,
                orderId: order.id,
                commissionId,
                amount
            });

            rewardTransactionId =
                recoveryResult.rewardTransactionId || null;
        }

        const [updateResult] = await conn.execute(
            `UPDATE affiliate_commissions
             SET status = 'confirmed',
                 reward_transaction_id = ?,
                 processed_at = NOW()
             WHERE id = ?
               AND status = 'pending'`,
            [
                rewardTransactionId,
                commissionId
            ]
        );

        if (updateResult.affectedRows !== 1) {
            throw new Error("AFFILIATE_COMMISSION_CONFIRM_FAILED");
        }

        await conn.commit();

        return {
            success: true,
            duplicate: false,
            commissionId,
            rewardTransactionId,
            eventType,
            amount: formatDecimal(amount),
            totalCredits: formatDecimal(targetAmount),
            recovery: recoveryResult
        };
    } catch (error) {
        try {
            await conn.rollback();
        } catch (rollbackError) {
            error.rollbackError = rollbackError;
        }

        throw error;
    } finally {
        conn.release();
    }
}

// =====================================================
// SETTLEMENT VALIDATION
// =====================================================

function settlementError(code, message) {
    const error = new Error(code);
    error.code = code;
    error.userMessage = message || code;
    return error;
}

function parseSettlementRawData(value) {
    if (!value) return {};

    if (typeof value === "object") {
        return value;
    }

    try {
        return JSON.parse(value);
    } catch {
        return {};
    }
}


async function assertOrderSettlementConfirmed(conn, order) {
    if (!order.network_id || !order.payment_advice_id) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_NOT_FOUND",
            "Order chưa có Network ID hoặc Payment Advice ID."
        );
    }

    if (
        String(order.currency || "").trim().toUpperCase() !== "VND"
    ) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_CURRENCY_INVALID",
            "Chỉ hỗ trợ xác nhận Settlement bằng VND."
        );
    }

    let orderPayout;

    try {
        orderPayout = parsePayout(order.payout);
    } catch {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_PAYOUT_INVALID",
            "Payout của Order không hợp lệ."
        );
    }

    if (orderPayout <= 0n) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_PAYOUT_INVALID",
            "Payout của Order phải lớn hơn 0."
        );
    }

    // Phải có đúng một xác nhận thanh toán đang hiệu lực.
    const [confirmationRows] = await conn.execute(
        `SELECT
            id,
            order_id,
            settlement_id,
            payment_status,
            confirmed_by,
            confirmed_at
         FROM affiliate_order_payment_confirmations
         WHERE order_id = ?
           AND status = 'confirmed'
         ORDER BY id DESC
         LIMIT 2
         FOR UPDATE`,
        [order.id]
    );

    if (!confirmationRows.length) {
        throw settlementError(
            "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_MISSING",
            "Order chưa được xác nhận thanh toán."
        );
    }

    if (confirmationRows.length !== 1) {
        throw settlementError(
            "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_AMBIGUOUS",
            "Order có nhiều xác nhận thanh toán đang hiệu lực."
        );
    }

    const confirmation = confirmationRows[0];

    if (
        String(confirmation.payment_status || "").trim().toLowerCase() !== "paid" ||
        !confirmation.confirmed_by ||
        !confirmation.confirmed_at ||
        !confirmation.settlement_id
    ) {
        throw settlementError(
            "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_INVALID",
            "Thông tin xác nhận thanh toán không hợp lệ."
        );
    }

    // Settlement phải đúng với xác nhận của Order.
    // Không bắt buộc Settlement.status = confirmed.
    const [settlementRows] = await conn.execute(
        `SELECT
            id,
            network_id,
            payment_advice_id,
            currency,
            source_payment_status,
            status,
            raw_data
         FROM affiliate_settlements
         WHERE id = ?
           AND network_id = ?
           AND payment_advice_id = ?
           AND status <> 'rejected'
         LIMIT 2
         FOR UPDATE`,
        [
            confirmation.settlement_id,
            order.network_id,
            order.payment_advice_id
        ]
    );

    if (settlementRows.length !== 1) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_NOT_FOUND",
            "Không tìm thấy Settlement hợp lệ tương ứng với xác nhận Order."
        );
    }

    const settlement = settlementRows[0];

    if (
        String(settlement.currency || "").trim().toUpperCase() !== "VND" ||
        normalizeStatus(settlement.source_payment_status) !== "paid"
    ) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_CONFIRMATION_INVALID",
            "Settlement không có trạng thái thanh toán VND hợp lệ."
        );
    }

    const rawData = parseSettlementRawData(settlement.raw_data);

    if (rawData.reportPairMatched !== true) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_REPORT_MISMATCH",
            "Payment Bill và Payment Advice chưa được đối soát khớp."
        );
    }

    // Kiểm tra đúng một Settlement Item.
    const [itemRows] = await conn.execute(
        `SELECT
            id,
            settlement_id,
            order_id,
            amount,
            currency,
            reconciliation_status
         FROM affiliate_settlement_items
         WHERE settlement_id = ?
           AND order_id = ?
         LIMIT 2
         FOR UPDATE`,
        [settlement.id, order.id]
    );

    if (!itemRows.length) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_FOUND",
            "Order chưa có Settlement Item tương ứng."
        );
    }

    if (itemRows.length !== 1) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMBIGUOUS",
            "Có nhiều Settlement Item cho cùng một Order."
        );
    }

    const item = itemRows[0];

    if (
        String(item.reconciliation_status || "").trim().toLowerCase() !== "matched"
    ) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_MATCHED",
            "Settlement Item chưa được đối soát matched."
        );
    }

    if (
        String(item.currency || "").trim().toUpperCase() !== "VND"
    ) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_ITEM_CURRENCY_INVALID",
            "Settlement Item không sử dụng VND."
        );
    }

    let itemAmount;

    try {
        itemAmount = parsePayout(item.amount);
    } catch {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID",
            "Số tiền Settlement Item không hợp lệ."
        );
    }

    if (itemAmount !== orderPayout) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_AMOUNT_MISMATCH",
            "Payout của Order không khớp số tiền Settlement Item."
        );
    }

    return {
        confirmationId: confirmation.id,
        settlementId: settlement.id,
        settlementItemId: item.id,
        verifiedAmount: formatDecimal(itemAmount)
    };
}

// =====================================================
// EXPORTS
// =====================================================

module.exports = {
    processOrderCommission
};
