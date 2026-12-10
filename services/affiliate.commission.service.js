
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
            c.id AS attributed_click_id,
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

    const order = rows[0];

    if (
        !order.click_id ||
        !order.attributed_click_id ||
        !order.attributed_user_id
    ) {
        throw new Error("AFFILIATE_ORDER_NOT_ATTRIBUTED");
    }

    const orderAttributionStatus = normalizeStatus(
        order.attribution_status
    );

    const clickAttributionStatus = normalizeStatus(
        order.click_attribution_status
    );

    if (
        !["verified", "matched"].includes(orderAttributionStatus) ||
        !["verified", "matched"].includes(clickAttributionStatus)
    ) {
        throw new Error("AFFILIATE_ORDER_NOT_ATTRIBUTED");
    }

    if (
        Number(order.attributed_user_id) <= 0 ||
        !Number.isSafeInteger(Number(order.attributed_user_id))
    ) {
        throw new Error("AFFILIATE_ORDER_NOT_ATTRIBUTED");
    }

    return order;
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
    if (!data || typeof data !== "object") {
        throw new Error("INVALID_AFFILIATE_COMMISSION_EVENT");
    }

    const networkId = positiveId(data.networkId);
    const orderId = positiveId(data.orderId);

    const eventType = String(data.eventType || "")
        .trim()
        .toLowerCase();

    const allowedEventTypes = [
        "commission",
        "adjustment",
        "reversal"
    ];

    if (!allowedEventTypes.includes(eventType)) {
        throw new Error(
            "INVALID_AFFILIATE_COMMISSION_EVENT_TYPE"
        );
    }

// data.amount đã là minor units (1/100 Credit).
// Không gọi parsePayout() vì sẽ nhân thêm DECIMAL_SCALE.
let amount;

try {
    amount = BigInt(data.amount);
} catch {
    throw new Error(
        "INVALID_AFFILIATE_COMMISSION_AMOUNT"
    );
}

if (
    amount <= 0n ||
    amount > MAX_CREDITS_MINOR
) {
    throw new Error(
        "INVALID_AFFILIATE_COMMISSION_AMOUNT"
    );
}
    const currency = String(data.currency || "VND")
        .trim()
        .toUpperCase();

    if (currency !== "VND") {
        throw new Error(
            "UNSUPPORTED_AFFILIATE_CURRENCY"
        );
    }

    if (
        !data.sourceVersion ||
        typeof data.sourceVersion !== "object" ||
        Array.isArray(data.sourceVersion)
    ) {
        throw new Error(
            "INVALID_AFFILIATE_COMMISSION_SOURCE"
        );
    }

    const amountText = formatDecimal(amount);

    const eventHash = makeHash({
        networkId: String(networkId),
        orderId: String(orderId),
        eventType,
        amount: amountText,
        sourceVersion: data.sourceVersion
    });

    const [existing] = await conn.execute(
        `SELECT
            id,
            reward_transaction_id,
            status
         FROM affiliate_commissions
         WHERE network_id = ?
           AND source_record_hash = ?
         LIMIT 1
         FOR UPDATE`,
        [
            networkId,
            eventHash
        ]
    );

    if (existing.length) {
        return {
            duplicate: true,
            commissionId: String(existing[0].id),
            rewardTransactionId:
                existing[0].reward_transaction_id,
            status: existing[0].status,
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
            networkId,
            orderId,
            eventType,
            amountText,
            currency,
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
    if (!data || typeof data !== "object") {
        throw new Error("INVALID_AFFILIATE_RECOVERY_DATA");
    }

    const userId = positiveId(
        data.userId,
        "INVALID_USER_ID"
    );

    const orderId = positiveId(
        data.orderId,
        "INVALID_AFFILIATE_ORDER_ID"
    );

    const commissionId = positiveId(
        data.commissionId,
        "INVALID_AFFILIATE_COMMISSION_ID"
    );

    let amount;

    try {
        amount = BigInt(data.amount);
    } catch (error) {
        throw new Error("INVALID_RECOVERY_AMOUNT");
    }

    if (
        amount <= 0n ||
        amount > MAX_CREDITS_MINOR
    ) {
        throw new Error("INVALID_RECOVERY_AMOUNT");
    }

    // =====================================================
    // 1. LOCK WALLET FIRST
    // =====================================================

    await conn.execute(
        `INSERT IGNORE INTO reward_wallets (user_id)
         VALUES (?)`,
        [userId]
    );

    const [walletRows] = await conn.execute(
        `SELECT
            id,
            user_id,
            balance,
            status
         FROM reward_wallets
         WHERE user_id = ?
         LIMIT 1
         FOR UPDATE`,
        [userId]
    );

    if (walletRows.length !== 1) {
        throw new Error("WALLET_NOT_FOUND");
    }

    const wallet = walletRows[0];

    if (
        String(wallet.status || "")
            .trim()
            .toLowerCase() !== "active"
    ) {
        throw new Error("WALLET_LOCKED");
    }

    const balance = parseDecimal(
        wallet.balance,
        {
            error: "INVALID_WALLET_BALANCE"
        }
    );

    if (
        balance < 0n ||
        balance > MAX_CREDITS_MINOR
    ) {
        throw new Error("INVALID_WALLET_BALANCE");
    }

    // =====================================================
    // 2. LOCK RECOVERY
    // =====================================================

        const [recoveryRows] = await conn.execute(
            `SELECT
                id,
                user_id,
                order_id,
                commission_id,
                amount,
                recovered_amount,
                status
            FROM affiliate_credit_recoveries
            WHERE commission_id = ?
            LIMIT 1
            FOR UPDATE`,
            [commissionId]
        );

        let recovery;

        if (recoveryRows.length) {
            recovery = recoveryRows[0];

            if (
                Number(recovery.user_id) !== userId ||
                String(recovery.order_id) !== String(orderId) ||
                String(recovery.commission_id) !== String(commissionId)
            ) {
                throw new Error(
                    "AFFILIATE_RECOVERY_CONFLICT"
                );
            }

            // Recovery đã hủy là trạng thái kết thúc.
            // Không cho phép kích hoạt lại hoặc thu hồi thêm Credits.
            if (
                String(recovery.status || "")
                    .trim()
                    .toLowerCase() === "cancelled"
            ) {
                throw new Error(
                    "AFFILIATE_RECOVERY_ALREADY_CANCELLED"
                );
            }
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
                orderId,
                commissionId,
                formatDecimal(amount)
            ]
        );

        recovery = {
            id: insertResult.insertId,
            user_id: userId,
            order_id: orderId,
            commission_id: commissionId,
            amount: formatDecimal(amount),
            recovered_amount: "0.00",
            status: "pending"
        };
    }

    // =====================================================
    // 3. VALIDATE RECOVERY AMOUNTS
    // =====================================================

    const recoveredBefore = parseDecimal(
        recovery.recovered_amount,
        {
            error: "INVALID_RECOVERY_AMOUNT"
        }
    );

    if (
        recoveredBefore < 0n ||
        recoveredBefore > MAX_CREDITS_MINOR
    ) {
        throw new Error(
            "INVALID_RECOVERY_AMOUNT"
        );
    }

    if (amount < recoveredBefore) {
        throw new Error(
            "AFFILIATE_RECOVERY_AMOUNT_BELOW_RECOVERED"
        );
    }

    const recoveryStatus = amount === recoveredBefore
        ? "recovered"
        : recoveredBefore > 0n
            ? "partial"
            : "pending";

    await conn.execute(
        `UPDATE affiliate_credit_recoveries
         SET amount = ?,
             status = ?
         WHERE id = ?`,
        [
            formatDecimal(amount),
            recoveryStatus,
            recovery.id
        ]
    );

    recovery.amount = formatDecimal(amount);
    recovery.recovered_amount = formatDecimal(
        recoveredBefore
    );
    recovery.status = recoveryStatus;

    // =====================================================
    // 4. CALCULATE REMAINING RECOVERY
    // =====================================================

    const remaining = amount - recoveredBefore;

    if (remaining === 0n) {
        return {
            recoveryId: String(recovery.id),
            amount: formatDecimal(amount),
            recoveredAmount: formatDecimal(recoveredBefore),
            remainingAmount: "0.00",
            status: "recovered",
            rewardTransactionId: null
        };
    }

    const collectAmount = balance < remaining
        ? balance
        : remaining;

    if (collectAmount <= 0n) {
        return {
            recoveryId: String(recovery.id),
            amount: formatDecimal(amount),
            recoveredAmount: formatDecimal(recoveredBefore),
            remainingAmount: formatDecimal(remaining),
            status: recoveryStatus,
            rewardTransactionId: null
        };
    }

    // =====================================================
    // 5. COLLECT CREDITS THROUGH REWARD LEDGER
    // =====================================================

    const recoveredAfter = recoveredBefore + collectAmount;

    const idempotencyKey =
        `affiliate:recovery:${recovery.id}:${formatDecimal(recoveredAfter)}`;

    const rewardResult =
        await rewardService.reverseCreditWithConnection(
            conn,
            {
                userId,
                amount: formatDecimal(collectAmount),
                idempotencyKey,
                referenceType: "affiliate_credit_recovery",
                referenceId: String(recovery.id),
                description: "Thu hồi Credits hoa hồng Affiliate",
                metadata: {
                    orderId: String(orderId),
                    commissionId: String(commissionId),
                    recoveryId: String(recovery.id)
                }
            }
        );

    if (
        !rewardResult ||
        !rewardResult.transactionId
    ) {
        throw new Error(
            "AFFILIATE_RECOVERY_TRANSACTION_FAILED"
        );
    }

    // =====================================================
    // 6. UPDATE RECOVERY AFTER SUCCESSFUL LEDGER ENTRY
    // =====================================================

    const status = recoveredAfter >= amount
        ? "recovered"
        : "partial";

    const [updateResult] = await conn.execute(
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

    if (updateResult.affectedRows !== 1) {
        throw new Error(
            "AFFILIATE_RECOVERY_UPDATE_FAILED"
        );
    }

    return {
        recoveryId: String(recovery.id),
        amount: formatDecimal(amount),
        recoveredAmount: formatDecimal(recoveredAfter),
        remainingAmount: formatDecimal(
            amount - recoveredAfter
        ),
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

        let settlementItem = null;
        let targetAmount = 0n;

        // =====================================================
        // 1. DETERMINE TARGET COMMISSION
        // =====================================================

        if (isTerminallyRejectedOrder(order)) {
            targetAmount = 0n;
        } else if (isConfirmedOrder(order)) {
            const settlementValidation =
                await assertOrderSettlementConfirmed(conn, order);

            const [settlementRows] = await conn.execute(
                `SELECT
                    si.id AS settlement_item_id,
                    si.settlement_id,
                    si.order_id,
                    si.amount AS settlement_amount,
                    si.currency AS item_currency,
                    si.reconciliation_status,
                    s.payment_advice_id,
                    s.currency AS settlement_currency,
                    s.source_payment_status,
                    s.status AS settlement_status
                 FROM affiliate_settlement_items si
                 INNER JOIN affiliate_settlements s
                    ON s.id = si.settlement_id
                 WHERE si.id = ?
                   AND si.settlement_id = ?
                   AND si.order_id = ?
                   AND s.network_id = ?
                   AND s.payment_advice_id = ?
                   AND s.status <> 'rejected'
                 LIMIT 1
                 FOR UPDATE`,
                [
                    settlementValidation.settlementItemId,
                    settlementValidation.settlementId,
                    order.id,
                    order.network_id,
                    order.payment_advice_id
                ]
            );

            if (settlementRows.length !== 1) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ITEM_NOT_FOUND"
                );
            }

            settlementItem = settlementRows[0];

            if (
                String(settlementItem.reconciliation_status || "")
                    .trim()
                    .toLowerCase() !== "matched" ||
                String(settlementItem.source_payment_status || "")
                    .trim()
                    .toLowerCase() !== "paid" ||
                String(settlementItem.item_currency || "")
                    .trim()
                    .toUpperCase() !== "VND" ||
                String(settlementItem.settlement_currency || "")
                    .trim()
                    .toUpperCase() !== "VND"
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ITEM_INVALID"
                );
            }

            targetAmount = parsePayout(
                settlementItem.settlement_amount
            );

            if (
                targetAmount <= 0n ||
                targetAmount !== parsePayout(
                    settlementValidation.verifiedAmount
                )
            ) {
                throw new Error(
                    "INVALID_AFFILIATE_SETTLEMENT_AMOUNT"
                );
            }
        } else {
            throw new Error(
                "AFFILIATE_COMMISSION_NOT_CONFIRMED"
            );
        }

        // =====================================================
        // 2. VALIDATE ORDER ATTRIBUTION AND CURRENCY
        // =====================================================

        const orderAttributionStatus = normalizeStatus(
            order.attribution_status
        );

        if (
            !order.click_id ||
            !order.attributed_click_id ||
            !order.attributed_user_id ||
            !["verified", "matched"].includes(orderAttributionStatus) ||
            !["verified", "matched"].includes(
                normalizeStatus(order.click_attribution_status)
            )
        ) {
            throw new Error(
                "AFFILIATE_ORDER_NOT_ATTRIBUTED"
            );
        }


        if (
            String(order.currency || "")
                .trim()
                .toUpperCase() !== "VND"
        ) {
            throw new Error(
                "UNSUPPORTED_AFFILIATE_CURRENCY"
            );
        }

        // =====================================================
        // 3. CALCULATE COMMISSION DIFFERENCE
        // =====================================================

        const currentTotal = await getCommissionTotal(
            conn,
            order.id
        );

        if (currentTotal < 0n) {
            throw new Error(
                "INVALID_AFFILIATE_COMMISSION_TOTAL"
            );
        }

        const difference = targetAmount - currentTotal;

        // =====================================================
        // 4. IDEMPOTENT DUPLICATE CHECK
        // =====================================================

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

            const existingCommission =
                existingCommissionRows[0] || null;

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

        // =====================================================
        // 5. CHECK OUTSTANDING RECOVERY
        // =====================================================

        if (
            difference > 0n &&
            await hasOutstandingRecovery(conn, order.id)
        ) {
            throw new Error(
                "AFFILIATE_RECOVERY_RECONCILIATION_REQUIRED"
            );
        }

        // =====================================================
        // 6. CREATE COMMISSION EVENT
        // =====================================================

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
                orderGrossPayout: String(
                    order.payout ?? "0"
                ),
                settlementId: settlementItem
                    ? String(settlementItem.settlement_id)
                    : null,
                settlementItemId: settlementItem
                    ? String(settlementItem.settlement_item_id)
                    : null,
                paymentAdviceId: settlementItem
                    ? String(settlementItem.payment_advice_id)
                    : null,
                settlementNetAmount: settlementItem
                    ? formatDecimal(targetAmount)
                    : "0",
                paymentStatus: order.payment_status,
                validity: order.validity,
                orderStatus: order.order_status,
                returnedTime: order.returned_time || null,
                updatedAt: order.updated_at || null
            }
        });

        if (event.duplicate) {
            throw new Error(
                "AFFILIATE_COMMISSION_EVENT_DUPLICATE"
            );
        }

        const commissionId = event.commissionId;
        const idempotencyKey = makeIdempotencyKey(
            event.eventHash
        );

        let rewardTransactionId = null;
        let recoveryResult = null;

        // =====================================================
        // 7. ISSUE CREDITS OR COLLECT RECOVERY
        // =====================================================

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
                            payout: formatDecimal(targetAmount),
                            orderGrossPayout: String(
                                order.payout ?? "0"
                            ),
                            settlementId: settlementItem
                                ? String(settlementItem.settlement_id)
                                : null,
                            settlementItemId: settlementItem
                                ? String(settlementItem.settlement_item_id)
                                : null,
                            paymentAdviceId: settlementItem
                                ? String(settlementItem.payment_advice_id)
                                : null
                        }
                    }
                );

            if (
                !rewardResult ||
                !rewardResult.transactionId
            ) {
                throw new Error(
                    "AFFILIATE_REWARD_TRANSACTION_FAILED"
                );
            }

            rewardTransactionId =
                rewardResult.transactionId;
        } else {
            recoveryResult = await createAndCollectRecovery(
                conn,
                {
                    userId: order.attributed_user_id,
                    orderId: order.id,
                    commissionId,
                    amount
                }
            );

            rewardTransactionId =
                recoveryResult.rewardTransactionId || null;
        }

        // =====================================================
        // 8. CONFIRM COMMISSION EVENT
        // =====================================================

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
            throw new Error(
                "AFFILIATE_COMMISSION_CONFIRM_FAILED"
            );
        }

        // =====================================================
        // 9. COMMIT
        // =====================================================

        await conn.commit();

        return {
            success: true,
            duplicate: false,
            commissionId,
            rewardTransactionId,
            eventType,
            amount: formatDecimal(amount),
            totalCredits: formatDecimal(targetAmount),
            settlementId: settlementItem
                ? String(settlementItem.settlement_id)
                : null,
            settlementItemId: settlementItem
                ? String(settlementItem.settlement_item_id)
                : null,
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
        String(confirmation.payment_status || "")
            .trim()
            .toLowerCase() !== "paid" ||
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
            final_amount,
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

    if (
        !rawData ||
        rawData.reconciliationType !== "report_level" ||
        rawData.reportPairMatched !== true
    ) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_REPORT_MISMATCH",
            "Payment Bill và Payment Advice chưa được đối soát khớp."
        );
    }

    // Payment Advice Final Amount là tổng Net duy nhất
    // được phép phân bổ cho toàn bộ Settlement Items.
    let adviceFinalAmount;

    try {
        adviceFinalAmount = parsePayout(settlement.final_amount);
    } catch {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_FINAL_AMOUNT_INVALID",
            "Payment Advice Final Amount không hợp lệ."
        );
    }

    if (adviceFinalAmount <= 0n) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_FINAL_AMOUNT_INVALID",
            "Payment Advice Final Amount phải lớn hơn 0."
        );
    }

    // Khóa toàn bộ Settlement Items để kiểm tra tổng phân bổ.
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
         ORDER BY id ASC
         FOR UPDATE`,
        [settlement.id]
    );

    if (!itemRows.length) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_ITEMS_NOT_FOUND",
            "Settlement chưa có Order Items được phân bổ."
        );
    }

    let allocatedTotal = 0n;
    let orderItems = [];

    for (const item of itemRows) {
        if (
            String(item.reconciliation_status || "")
                .trim()
                .toLowerCase() !== "matched"
        ) {
            throw settlementError(
                "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_MATCHED",
                "Có Settlement Item chưa được đối soát matched."
            );
        }

        if (
            String(item.currency || "").trim().toUpperCase() !== "VND"
        ) {
            throw settlementError(
                "AFFILIATE_ORDER_SETTLEMENT_ITEM_CURRENCY_INVALID",
                "Có Settlement Item không sử dụng VND."
            );
        }

        let itemAmount;

        try {
            itemAmount = parsePayout(item.amount);
        } catch {
            throw settlementError(
                "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID",
                "Có Settlement Item chứa số tiền không hợp lệ."
            );
        }

        if (itemAmount <= 0n) {
            throw settlementError(
                "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID",
                "Số tiền Settlement Item phải lớn hơn 0."
            );
        }

        allocatedTotal += itemAmount;

        if (String(item.order_id) === String(order.id)) {
            orderItems.push({
                id: item.id,
                amount: itemAmount
            });
        }
    }

    // Phải có đúng một Item cho Order hiện tại.
    if (!orderItems.length) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_FOUND",
            "Order chưa có Settlement Item tương ứng."
        );
    }

    if (orderItems.length !== 1) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMBIGUOUS",
            "Có nhiều Settlement Item cho cùng một Order."
        );
    }

    // Tổng Net phân bổ phải bằng chính xác Advice Final Amount.
    if (allocatedTotal !== adviceFinalAmount) {
        throw settlementError(
            "AFFILIATE_ORDER_SETTLEMENT_ALLOCATION_MISMATCH",
            "Tổng Net phân bổ không bằng Payment Advice Final Amount."
        );
    }

    const orderItem = orderItems[0];

    return {
        confirmationId: confirmation.id,
        settlementId: settlement.id,
        settlementItemId: orderItem.id,
        verifiedAmount: formatDecimal(orderItem.amount),
        adviceFinalAmount: formatDecimal(adviceFinalAmount),
        allocatedTotal: formatDecimal(allocatedTotal)
    };
}


// =====================================================
// EXPORTS
// =====================================================

module.exports = {
    processOrderCommission
};
