
"use strict";

const { writeAudit } = require("./contributor.audit.service");
const db = require("../db");

// DECIMAL(20,2) UNSIGNED: 18 chữ số nguyên + 2 chữ số thập phân.
const MAX_CREDITS_MINOR = 99999999999999999999n;
const DECIMAL_SCALE = 100n;

function parsePositiveId(value, errorCode) {
    if (
        value == null ||
        typeof value === "boolean" ||
        !/^[1-9]\d*$/.test(String(value).trim())
    ) {
        throw new Error(errorCode);
    }

    const id = Number(value);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(errorCode);
    }

    return id;
}

/**
 * Chuyển Credits thành đơn vị nội bộ 1/100 Credit.
 * Không dùng Number để tính toán tiền.
 */
function parseCredits(value) {
    if (value == null || typeof value === "boolean") {
        throw new Error("INVALID_AMOUNT");
    }

    const text = String(value).trim();

    if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
        throw new Error("INVALID_AMOUNT");
    }

    const [integerPart, decimalPart = ""] = text.split(".");

    let amount;

    try {
        amount =
            BigInt(integerPart) * DECIMAL_SCALE +
            BigInt((decimalPart + "00").slice(0, 2));
    } catch {
        throw new Error("INVALID_AMOUNT");
    }

    if (amount <= 0n || amount > MAX_CREDITS_MINOR) {
        throw new Error("INVALID_AMOUNT");
    }

    return amount;
}

/**
 * Đọc DECIMAL từ database, cho phép 0.00.
 */
function parseStoredCredits(value) {
    if (value == null || typeof value === "boolean") {
        throw new Error("INVALID_STORED_AMOUNT");
    }

    const text = String(value).trim();

    if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
        throw new Error("INVALID_STORED_AMOUNT");
    }

    const [integerPart, decimalPart = ""] = text.split(".");

    let amount;

    try {
        amount =
            BigInt(integerPart) * DECIMAL_SCALE +
            BigInt((decimalPart + "00").slice(0, 2));
    } catch {
        throw new Error("INVALID_STORED_AMOUNT");
    }

    if (amount < 0n || amount > MAX_CREDITS_MINOR) {
        throw new Error("INVALID_STORED_AMOUNT");
    }

    return amount;
}

/**
 * Chuyển đơn vị nội bộ thành chuỗi DECIMAL đúng 2 chữ số.
 */
function formatCredits(value) {
    const amount = BigInt(value);

    if (amount < 0n || amount > MAX_CREDITS_MINOR) {
        throw new Error("INVALID_AMOUNT");
    }

    const whole = amount / DECIMAL_SCALE;
    const fraction = (amount % DECIMAL_SCALE)
        .toString()
        .padStart(2, "0");

    return `${whole}.${fraction}`;
}

function outputCredits(value) {
    return formatCredits(parseStoredCredits(value));
}

function validateInput(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("INVALID_INPUT");
    }

    const userId = parsePositiveId(data.userId, "INVALID_USER_ID");

    if (!["credit", "debit"].includes(data.type)) {
        throw new Error("INVALID_TRANSACTION_TYPE");
    }

    if (
        typeof data.source !== "string" ||
        !data.source.trim() ||
        data.source.trim().length > 40
    ) {
        throw new Error("INVALID_SOURCE");
    }

    if (
        typeof data.idempotencyKey !== "string" ||
        !data.idempotencyKey.trim() ||
        data.idempotencyKey.trim().length > 120
    ) {
        throw new Error("INVALID_IDEMPOTENCY_KEY");
    }

    if (
        data.description != null &&
        String(data.description).length > 255
    ) {
        throw new Error("DESCRIPTION_TOO_LONG");
    }

    if (
        data.referenceType != null &&
        String(data.referenceType).length > 50
    ) {
        throw new Error("INVALID_REFERENCE_TYPE");
    }

    if (
        data.referenceId != null &&
        String(data.referenceId).length > 100
    ) {
        throw new Error("INVALID_REFERENCE_ID");
    }

    const actorUserId = data.actorUserId == null
        ? null
        : parsePositiveId(data.actorUserId, "INVALID_ACTOR_ID");

    const createdByAdminId = data.createdByAdminId == null
        ? null
        : parsePositiveId(
            data.createdByAdminId,
            "INVALID_ADMIN_ID"
        );

    return {
        ...data,
        userId,
        actorUserId,
        createdByAdminId,
        amount: parseCredits(data.amount),
        source: data.source.trim(),
        idempotencyKey: data.idempotencyKey.trim(),
        referenceType: data.referenceType == null
            ? null
            : String(data.referenceType),
        referenceId: data.referenceId == null
            ? null
            : String(data.referenceId)
    };
}

function assertIdempotencyMatch(existing, data) {
    if (String(existing.user_id) !== String(data.userId)) {
        throw new Error("IDEMPOTENCY_KEY_CONFLICT");
    }

    if (
        existing.type !== data.type ||
        existing.source !== data.source ||
        parseStoredCredits(existing.amount) !== data.amount ||
        (existing.reference_type || null) !== data.referenceType ||
        (existing.reference_id == null
            ? null
            : String(existing.reference_id)) !== data.referenceId
    ) {
        throw new Error("IDEMPOTENCY_KEY_REUSED");
    }
}

/**
 * Thu hồi các khoản Affiliate còn thiếu bằng Credits vừa được cộng.
 *
 * Yêu cầu:
 * - Caller đã khóa wallet FOR UPDATE.
 * - Caller đang quản lý transaction.
 * - Không tự commit hoặc rollback.
 */
async function processPendingRecoveriesWithConnection(
    conn,
    data,
    wallet
) {
    let availableCredit = data.amount;
    let currentBalance = parseStoredCredits(wallet.balance);
    const recoveries = [];

    if (availableCredit <= 0n) {
        return {
            recoveredAmount: 0n,
            remainingCredit: availableCredit,
            currentBalance,
            recoveries
        };
    }

    const [rows] = await conn.execute(
        `SELECT
            id,
            commission_id,
            amount,
            recovered_amount
         FROM affiliate_credit_recoveries
         WHERE user_id = ?
           AND status IN ('pending', 'partial')
           AND recovered_amount < amount
         ORDER BY id ASC
         FOR UPDATE`,
        [data.userId]
    );

    for (const recovery of rows) {
        if (availableCredit <= 0n) break;

        const debtAmount = parseStoredCredits(recovery.amount);
        const recoveredBefore = parseStoredCredits(
            recovery.recovered_amount
        );

        if (recoveredBefore > debtAmount) {
            throw new Error("INVALID_RECOVERY_AMOUNT");
        }

        const debtRemaining = debtAmount - recoveredBefore;

        if (debtRemaining <= 0n) continue;

        const deduction = debtRemaining < availableCredit
            ? debtRemaining
            : availableCredit;

        const recoveredAfter = recoveredBefore + deduction;
        const balanceBefore = currentBalance;
        const balanceAfter = balanceBefore - deduction;

        if (balanceAfter < 0n) {
            throw new Error("INSUFFICIENT_CREDITS_FOR_RECOVERY");
        }

        const recoveryId = String(recovery.id);
        const commissionId = String(recovery.commission_id);

        const idempotencyKey =
            `affiliate:recovery:${recoveryId}:${formatCredits(recoveredAfter)}`;

        await conn.execute(
            `UPDATE reward_wallets
             SET balance = ?
             WHERE id = ?`,
            [
                formatCredits(balanceAfter),
                wallet.id
            ]
        );

        const [result] = await conn.execute(
            `INSERT INTO reward_transactions (
                wallet_id,
                user_id,
                type,
                source,
                amount,
                balance_before,
                balance_after,
                reference_type,
                reference_id,
                idempotency_key,
                description,
                metadata,
                created_by_admin_id
            ) VALUES (
                ?, ?, 'reversal', 'affiliate',
                ?, ?, ?, ?, ?, ?, ?, ?, NULL
            )`,
            [
                wallet.id,
                data.userId,
                formatCredits(deduction),
                formatCredits(balanceBefore),
                formatCredits(balanceAfter),
                "affiliate_credit_recovery",
                recoveryId,
                idempotencyKey,
                "Thu hồi Credits Affiliate còn thiếu",
                JSON.stringify({
                    recoveryId,
                    commissionId,
                    originalCreditId: data.referenceId || null,
                    originalCreditSource: data.source,
                    recoveredBefore: formatCredits(recoveredBefore),
                    recoveredAfter: formatCredits(recoveredAfter)
                })
            ]
        );

        const status = recoveredAfter >= debtAmount
            ? "recovered"
            : "partial";

        await conn.execute(
            `UPDATE affiliate_credit_recoveries
             SET recovered_amount = ?,
                 status = ?
             WHERE id = ?`,
            [
                formatCredits(recoveredAfter),
                status,
                recovery.id
            ]
        );

        await writeAudit(conn, {
            actorUserId: data.actorUserId || null,
            targetUserId: data.userId,
            action: "credits.affiliate_recovery",
            entityType: "reward_transaction",
            entityId: result.insertId,
            oldData: {
                balance: formatCredits(balanceBefore),
                recoveredAmount: formatCredits(recoveredBefore),
                recoveryStatus: recoveredBefore > 0n
                    ? "partial"
                    : "pending"
            },
            newData: {
                balance: formatCredits(balanceAfter),
                amount: formatCredits(deduction),
                recoveredAmount: formatCredits(recoveredAfter),
                recoveryStatus: status,
                recoveryId,
                commissionId
            }
        });

        currentBalance = balanceAfter;
        availableCredit -= deduction;

        recoveries.push({
            recoveryId,
            commissionId,
            amount: formatCredits(deduction),
            recoveredAmount: formatCredits(recoveredAfter),
            remainingAmount: formatCredits(
                debtAmount - recoveredAfter
            ),
            status,
            transactionId: result.insertId
        });
    }

    return {
        recoveredAmount: data.amount - availableCredit,
        remainingCredit: availableCredit,
        currentBalance,
        recoveries
    };
}

/**
 * Giao dịch trên connection bên ngoài.
 * Không tự quản lý transaction.
 */
async function applyTransactionWithConnection(conn, input) {
    if (!conn || typeof conn.execute !== "function") {
        throw new Error("INVALID_DATABASE_CONNECTION");
    }

    const data = validateInput(input);

    await conn.execute(
        `INSERT IGNORE INTO reward_wallets (user_id)
         VALUES (?)`,
        [data.userId]
    );

    const [walletRows] = await conn.execute(
        `SELECT
            id,
            user_id,
            balance,
            lifetime_earned,
            lifetime_spent,
            status
         FROM reward_wallets
         WHERE user_id = ?
         LIMIT 1
         FOR UPDATE`,
        [data.userId]
    );

    if (!walletRows.length) {
        throw new Error("WALLET_NOT_FOUND");
    }

    const wallet = walletRows[0];

    if (wallet.status !== "active") {
        throw new Error("WALLET_LOCKED");
    }

    const [existingRows] = await conn.execute(
        `SELECT
            id,
            user_id,
            type,
            source,
            amount,
            balance_before,
            balance_after,
            reference_type,
            reference_id,
            idempotency_key,
            created_at
         FROM reward_transactions
         WHERE idempotency_key = ?
         LIMIT 1`,
        [data.idempotencyKey]
    );

    if (existingRows.length) {
        const existing = existingRows[0];

        assertIdempotencyMatch(existing, data);

        return {
            success: true,
            duplicate: true,
            transaction: existing,
            transactionId: existing.id,
            amount: outputCredits(existing.amount),
            balanceBefore: outputCredits(existing.balance_before),
            balanceAfter: outputCredits(existing.balance_after),
            currentBalance: outputCredits(wallet.balance),
            recovery: null
        };
    }

    const balanceBefore = parseStoredCredits(wallet.balance);
    const lifetimeEarned = parseStoredCredits(wallet.lifetime_earned);
    const lifetimeSpent = parseStoredCredits(wallet.lifetime_spent);

    let balanceAfter;

    if (data.type === "credit") {
        balanceAfter = balanceBefore + data.amount;

        if (balanceAfter > MAX_CREDITS_MINOR) {
            throw new Error("BALANCE_OVERFLOW");
        }

        if (lifetimeEarned + data.amount > MAX_CREDITS_MINOR) {
            throw new Error("LIFETIME_EARNED_OVERFLOW");
        }
    } else {
        if (balanceBefore < data.amount) {
            throw new Error("INSUFFICIENT_CREDITS");
        }

        balanceAfter = balanceBefore - data.amount;

        if (lifetimeSpent + data.amount > MAX_CREDITS_MINOR) {
            throw new Error("LIFETIME_SPENT_OVERFLOW");
        }
    }

    if (data.type === "credit") {
        await conn.execute(
            `UPDATE reward_wallets
             SET balance = ?,
                 lifetime_earned = ?
             WHERE id = ?`,
            [
                formatCredits(balanceAfter),
                formatCredits(lifetimeEarned + data.amount),
                wallet.id
            ]
        );
    } else {
        await conn.execute(
            `UPDATE reward_wallets
             SET balance = ?,
                 lifetime_spent = ?
             WHERE id = ?`,
            [
                formatCredits(balanceAfter),
                formatCredits(lifetimeSpent + data.amount),
                wallet.id
            ]
        );
    }

    const [result] = await conn.execute(
        `INSERT INTO reward_transactions (
            wallet_id,
            user_id,
            type,
            source,
            amount,
            balance_before,
            balance_after,
            reference_type,
            reference_id,
            idempotency_key,
            description,
            metadata,
            created_by_admin_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            wallet.id,
            data.userId,
            data.type,
            data.source,
            formatCredits(data.amount),
            formatCredits(balanceBefore),
            formatCredits(balanceAfter),
            data.referenceType,
            data.referenceId,
            data.idempotencyKey,
            data.description || null,
            data.metadata == null
                ? null
                : JSON.stringify(data.metadata),
            data.createdByAdminId
        ]
    );

    await writeAudit(conn, {
        actorUserId: data.actorUserId,
        targetUserId: data.userId,
        action: data.type === "credit"
            ? "credits.credited"
            : "credits.debited",
        entityType: "reward_transaction",
        entityId: result.insertId,
        oldData: {
            balance: formatCredits(balanceBefore)
        },
        newData: {
            balance: formatCredits(balanceAfter),
            type: data.type,
            amount: formatCredits(data.amount),
            source: data.source,
            referenceType: data.referenceType,
            referenceId: data.referenceId
        }
    });

    let recovery = null;
    let currentBalance = balanceAfter;

    if (data.type === "credit") {
        recovery = await processPendingRecoveriesWithConnection(
            conn,
            data,
            {
                ...wallet,
                balance: formatCredits(balanceAfter)
            }
        );

        currentBalance = recovery.currentBalance;
    }

    return {
        success: true,
        duplicate: false,
        transactionId: result.insertId,
        type: data.type,
        amount: formatCredits(data.amount),
        balanceBefore: formatCredits(balanceBefore),
        balanceAfter: formatCredits(currentBalance),
        currentBalance: formatCredits(currentBalance),
        recovery: recovery
            ? {
                recoveredAmount: formatCredits(
                    recovery.recoveredAmount
                ),
                remainingCredit: formatCredits(
                    recovery.remainingCredit
                ),
                recoveries: recovery.recoveries
            }
            : null
    };
}

/**
 * API cũ: tự quản lý connection và transaction.
 */
async function applyTransaction(input) {
    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        const result = await applyTransactionWithConnection(
            conn,
            input
        );

        await conn.commit();

        return result;
    } catch (err) {
        try {
            await conn.rollback();
        } catch (rollbackError) {
            err.rollbackError = rollbackError;
        }

        throw err;
    } finally {
        conn.release();
    }
}

async function creditWallet(data) {
    return applyTransaction({
        ...data,
        type: "credit"
    });
}

async function debitWallet(data) {
    return applyTransaction({
        ...data,
        type: "debit"
    });
}

async function creditWalletWithConnection(conn, data) {
    return applyTransactionWithConnection(conn, {
        ...data,
        type: "credit"
    });
}

async function debitWalletWithConnection(conn, data) {
    return applyTransactionWithConnection(conn, {
        ...data,
        type: "debit"
    });
}

/**
 * Đảo một khoản Credits Affiliate.
 * Caller quản lý transaction.
 */
async function reverseCreditWithConnection(conn, data) {
    if (!conn || typeof conn.execute !== "function") {
        throw new Error("INVALID_DATABASE_CONNECTION");
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("INVALID_INPUT");
    }

    const userId = parsePositiveId(data.userId, "INVALID_USER_ID");
    const amount = parseCredits(data.amount);

    if (
        typeof data.idempotencyKey !== "string" ||
        !data.idempotencyKey.trim() ||
        data.idempotencyKey.trim().length > 120
    ) {
        throw new Error("INVALID_IDEMPOTENCY_KEY");
    }

    if (
        data.referenceType != null &&
        String(data.referenceType).length > 50
    ) {
        throw new Error("INVALID_REFERENCE_TYPE");
    }

    if (
        data.referenceId != null &&
        String(data.referenceId).length > 100
    ) {
        throw new Error("INVALID_REFERENCE_ID");
    }

    const actorUserId = data.actorUserId == null
        ? null
        : parsePositiveId(data.actorUserId, "INVALID_ACTOR_ID");

    const referenceType = data.referenceType == null
        ? "affiliate_commission"
        : String(data.referenceType);

    const referenceId = data.referenceId == null
        ? null
        : String(data.referenceId);

    const idempotencyKey = data.idempotencyKey.trim();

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
            lifetime_earned,
            lifetime_spent,
            status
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

    const [existingRows] = await conn.execute(
        `SELECT
            id,
            user_id,
            type,
            source,
            amount,
            balance_before,
            balance_after,
            reference_type,
            reference_id
         FROM reward_transactions
         WHERE idempotency_key = ?
         LIMIT 1`,
        [idempotencyKey]
    );

    if (existingRows.length) {
        const existing = existingRows[0];

        if (
            String(existing.user_id) !== String(userId) ||
            existing.type !== "reversal" ||
            existing.source !== "affiliate" ||
            parseStoredCredits(existing.amount) !== amount ||
            (existing.reference_type || null) !== referenceType ||
            (existing.reference_id == null
                ? null
                : String(existing.reference_id)) !== referenceId
        ) {
            throw new Error("IDEMPOTENCY_KEY_REUSED");
        }

        return {
            success: true,
            duplicate: true,
            transactionId: existing.id,
            amount: outputCredits(existing.amount),
            balanceBefore: outputCredits(existing.balance_before),
            balanceAfter: outputCredits(existing.balance_after),
            currentBalance: outputCredits(wallet.balance)
        };
    }

    const balanceBefore = parseStoredCredits(wallet.balance);

    if (balanceBefore < amount) {
        throw new Error("INSUFFICIENT_CREDITS_FOR_REVERSAL");
    }

    const balanceAfter = balanceBefore - amount;

    await conn.execute(
        `UPDATE reward_wallets
         SET balance = ?
         WHERE id = ?`,
        [
            formatCredits(balanceAfter),
            wallet.id
        ]
    );

    const [result] = await conn.execute(
        `INSERT INTO reward_transactions (
            wallet_id,
            user_id,
            type,
            source,
            amount,
            balance_before,
            balance_after,
            reference_type,
            reference_id,
            idempotency_key,
            description,
            metadata,
            created_by_admin_id
        ) VALUES (
            ?, ?, 'reversal', 'affiliate',
            ?, ?, ?, ?, ?, ?, ?, ?, NULL
        )`,
        [
            wallet.id,
            userId,
            formatCredits(amount),
            formatCredits(balanceBefore),
            formatCredits(balanceAfter),
            referenceType,
            referenceId,
            idempotencyKey,
            data.description || "Đảo Credits hoa hồng Affiliate",
            data.metadata == null
                ? null
                : JSON.stringify(data.metadata)
        ]
    );

    await writeAudit(conn, {
        actorUserId,
        targetUserId: userId,
        action: "credits.reversed",
        entityType: "reward_transaction",
        entityId: result.insertId,
        oldData: {
            balance: formatCredits(balanceBefore)
        },
        newData: {
            balance: formatCredits(balanceAfter),
            type: "reversal",
            amount: formatCredits(amount),
            source: "affiliate",
            referenceType,
            referenceId
        }
    });

    return {
        success: true,
        duplicate: false,
        transactionId: result.insertId,
        type: "reversal",
        amount: formatCredits(amount),
        balanceBefore: formatCredits(balanceBefore),
        balanceAfter: formatCredits(balanceAfter),
        currentBalance: formatCredits(balanceAfter)
    };
}

module.exports = {
    creditWallet,
    debitWallet,
    creditWalletWithConnection,
    reverseCreditWithConnection,
    debitWalletWithConnection
};
