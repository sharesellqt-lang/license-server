
/* =====================================================
   TOOLS HUB — PLAN UPGRADE & CREDIT EXCHANGE

   Chức năng:
   - Xem số dư Credits của tài khoản.
   - Đổi Credits để nâng cấp PRO / VIP.
   - Xử lý chu kỳ tháng và năm.
   - Trừ Credits và cập nhật Plan trong Database.
   - Lưu lịch sử giao dịch nâng cấp.
   - Chống giao dịch trùng bằng Idempotency Key.

   API:
   - GET /wallet/balance
   - POST /upgrade

   Middleware:
   - middleware/auth.js

   Services:
   - services/planService.js
   - services/rewards.ledger.service.js

   Database:
   - users
   - reward_wallets
   - reward_transactions
   - user_plan_exchanges

   Vai trò trong hệ thống quyền:
   - Là một trong các nơi thực hiện thay đổi Plan tài khoản.
   - Chỉ tài khoản đã xác thực mới được nâng cấp.
   - Giá và số Credits được tính tại Backend.
   - Không nhận quyền PRO / VIP từ dữ liệu Frontend.
   - Plan chỉ được cập nhật sau khi giao dịch hợp lệ.

   Lưu ý:
   - Không cấp quyền chỉ dựa trên kết quả hiển thị Frontend.
   - Không bỏ qua transaction và kiểm tra số dư.
   - Phải đồng bộ thời hạn Plan với API /me và auth middleware.
===================================================== */

"use strict";

const express = require("express");
const crypto = require("crypto");

const router = express.Router();

const db = require("../db");
const authMiddleware = require("../middleware/auth");

const {
    getPlan,
    getPlanPrice
} = require("./plans");

const planService = require("../services/planService");
const {
    getPlanUpgradeQuote
} = require("../services/planUpgradeQuote.service");

const {
    debitWalletWithConnection
} = require("../services/rewards.ledger.service");

// =====================================================
// HELPERS
// =====================================================

function getDateMs(value) {
    if (!value) return null;

    if (value instanceof Date) {
        return value.getTime();
    }

    const text = String(value).trim();

    // MySQL DATETIME: YYYY-MM-DD HH:mm:ss
    // Dự án sử dụng múi giờ Việt Nam (+07:00).
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)
        ? text.replace(" ", "T") + "+07:00"
        : text;

    const timestamp = new Date(normalized).getTime();

    return Number.isFinite(timestamp) ? timestamp : null;
}

function getErrorCode(err) {
    return String(err?.code || err?.message || "UNKNOWN_ERROR");
}

function getHttpStatus(code) {
    const conflictErrors = [
        "PLAN_DOWNGRADE_NOT_ALLOWED",
        "UPGRADE_REQUIRES_PRORATED_PAYMENT",
        "UPGRADE_CYCLE_MISMATCH",
        "PLAN_EXCHANGE_IDEMPOTENCY_CONFLICT",
        "PLAN_EXCHANGE_STALE",
        "PRO_SUBSCRIPTION_EXPIRED",
        "PLAN_CYCLE_MISMATCH",
        "PRO_HISTORY_NOT_FOUND",
        "PRO_HISTORY_CHAIN_AMBIGUOUS",
        "PRO_HISTORY_CHAIN_INCOMPLETE",
    ];

    if (conflictErrors.includes(code)) {
        return 409;
    }

    const badRequestErrors = [
        "INSUFFICIENT_BALANCE",
        "INSUFFICIENT_CREDITS",
        "INVALID_AMOUNT",
        "INVALID_USER_ID",
        "INVALID_PLAN",
        "INVALID_CYCLE",
        "INVALID_PLAN_CYCLE",
        "INVALID_VIP_PRICE",
        "INVALID_UPGRADE_QUOTE",
        "INVALID_BANK_AMOUNT",
        "INVALID_CREDITS_AMOUNT",
    ];

    if (badRequestErrors.includes(code)) {
        return 400;
    }

    return 500;
}

async function getWalletBalance(conn, userId) {
    const [rows] = await conn.query(
        `SELECT balance
         FROM reward_wallets
         WHERE user_id = ?
         LIMIT 1`,
        [userId]
    );

    return rows.length ? String(rows[0].balance) : "0.00";
}

// =====================================================
// GET /wallet/balance
// =====================================================

router.get(
    "/wallet/balance",
    authMiddleware,
    async (req, res) => {
        try {
            const userId = req.user?.id;

            if (!userId) {
                return res.status(401).json({
                    error: "UNAUTHORIZED"
                });
            }

            const [rows] = await db.query(
                `SELECT balance, status
                 FROM reward_wallets
                 WHERE user_id = ?
                 LIMIT 1`,
                [userId]
            );

            if (!rows.length) {
                return res.json({
                    success: true,
                    balance: "0.00",
                    status: "active"
                });
            }

            return res.json({
                success: true,
                balance: String(rows[0].balance),
                status: rows[0].status
            });

        } catch (err) {
            console.error("WALLET BALANCE ERROR:", err);

            return res.status(500).json({
                error: "WALLET_BALANCE_ERROR"
            });
        }
    }
);
// =====================================================
// POST /upgrade
// Exchange Credits for PRO / VIP
// =====================================================

router.post(
    "/upgrade",
    authMiddleware,
    async (req, res) => {
        const userId = req.user?.id;

        const plan = String(req.body?.plan || "")
            .trim()
            .toLowerCase();

        const cycle = String(req.body?.cycle || "month")
            .trim()
            .toLowerCase();

        const idempotencyKey = String(
            req.body?.idempotencyKey || ""
        ).trim();

        if (!userId) {
            return res.status(401).json({
                error: "UNAUTHORIZED"
            });
        }

        if (!["pro", "vip"].includes(plan)) {
            return res.status(400).json({
                error: "INVALID_PLAN"
            });
        }

        if (!["month", "year"].includes(cycle)) {
            return res.status(400).json({
                error: "INVALID_CYCLE"
            });
        }

        if (
            !idempotencyKey ||
            idempotencyKey.length > 120
        ) {
            return res.status(400).json({
                error: "INVALID_IDEMPOTENCY_KEY"
            });
        }

        const planData = getPlan(plan);

        if (!planData) {
            return res.status(400).json({
                error: "PLAN_NOT_FOUND"
            });
        }

        if (
            !Array.isArray(planData.cycles) ||
            !planData.cycles.includes(cycle)
        ) {
            return res.status(400).json({
                error: "INVALID_CYCLE"
            });
        }

        // Giá luôn được tính ở backend.
        const price = getPlanPrice(plan, cycle);

        if (
            !Number.isSafeInteger(price) ||
            price <= 0
        ) {
            return res.status(400).json({
                error: "INVALID_PLAN_PRICE"
            });
        }

        let conn;
        let transactionStarted = false;

        try {
            conn = await db.getConnection();

            await conn.beginTransaction();
            transactionStarted = true;

            // =================================================
            // 1. IDEMPOTENCY CHECK
            // =================================================

            const [existingRows] = await conn.query(
                `SELECT *
                 FROM user_plan_exchanges
                 WHERE idempotency_key = ?
                 LIMIT 1
                 FOR UPDATE`,
                [idempotencyKey]
            );

            if (existingRows.length) {
                const existing = existingRows[0];

                const sameRequest =
                Number(existing.user_id) === Number(userId) &&
                existing.new_plan === plan &&
                existing.new_cycle === cycle;

                if (!sameRequest) {
                    const err = new Error(
                        "PLAN_EXCHANGE_IDEMPOTENCY_CONFLICT"
                    );

                    err.code = "PLAN_EXCHANGE_IDEMPOTENCY_CONFLICT";

                    throw err;
                }

                const balance = await getWalletBalance(
                    conn,
                    userId
                );

                await conn.commit();
                transactionStarted = false;

                return res.json({
                    success: true,
                    duplicate: true,
                    exchangeId: existing.id,
                    plan: existing.new_plan,
                    cycle: existing.new_cycle,
                    creditsAmount: String(existing.credits_amount),
                    balance,
                    expireAt: existing.new_expire_at
                });
            }

            // =================================================
            // 2. LOCK USER
            // =================================================

            const [userRows] = await conn.query(
                `SELECT
                    id,
                    plan,
                    cycle,
                    expire_at,
                    (expire_at IS NOT NULL AND expire_at > NOW()) AS is_active
                 FROM users
                 WHERE id = ?
                 LIMIT 1
                 FOR UPDATE`,
                [userId]
            );

            if (!userRows.length) {
                const err = new Error("USER_NOT_FOUND");
                err.code = "USER_NOT_FOUND";
                throw err;
            }

            const user = userRows[0];

            const previousPlan = String(
                user.plan || "free"
            ).toLowerCase();

            const previousCycle = user.cycle || "month";
            const previousExpireAt = user.expire_at || null;


            // =================================================
            // DETERMINE PRO → VIP UPGRADE AND CALCULATE CREDIT
            // =================================================

            const isActive = Number(user.is_active) === 1;

            const isProToVipUpgrade =
                isActive &&
                previousPlan === "pro" &&
                plan === "vip";

            let upgradeQuote = null;
            let amountToDebit = price;

            if (isProToVipUpgrade) {
                upgradeQuote = await getPlanUpgradeQuote(conn, {
                    userId,
                    cycle,
                    vipPrice: price
                });

                // Service trả amountDue dưới dạng chuỗi VND.
                amountToDebit = Number(upgradeQuote.amountDue);
            }

            if (
                !Number.isSafeInteger(amountToDebit) ||
                amountToDebit < 0 ||
                amountToDebit > price
            ) {
                throw new Error("INVALID_UPGRADE_QUOTE");
            }


            // =================================================
            // 3. CREATE EXCHANGE REFERENCE
            // =================================================

            const exchangeReference = crypto.randomUUID();

            // =================================================
            // 4. DEDUCT CREDITS
            // =================================================


            let debitResult = null;

            if (amountToDebit > 0) {
                debitResult = await debitWalletWithConnection(
                    conn,
                    {
                        userId,
                        amount: String(amountToDebit),

                        source: "plan_exchange",

                        referenceType: "plan_exchange",
                        referenceId: exchangeReference,

                        idempotencyKey,

                        description: `Exchange Credits for ${plan.toUpperCase()} (${cycle})`,

                        metadata: {
                            plan,
                            cycle,
                            previousPlan,
                            previousCycle,

                            vipPrice: isProToVipUpgrade ? price : null,

                            totalProCredit: upgradeQuote
                                ? upgradeQuote.totalProCredit
                                : 0,

                            appliedProCredit: upgradeQuote
                                ? upgradeQuote.appliedProCredit
                                : 0,

                            amountDue: amountToDebit
                        }
                    }
                );
            }

            // =================================================
            // 5. APPLY PLAN
            // =================================================

            let planResult;

            if (isProToVipUpgrade) {
                planResult = await planService.upgradePlan(
                    conn,
                    {
                        userId,
                        cycle,
                        expectedExpireMs: upgradeQuote.currentExpireMs
                    }
                );

            } else {
                // FREE → PRO/VIP hoặc gia hạn cùng gói.
                planResult = await planService.applyPlan(
                    conn,
                    {
                        userId,
                        plan,

                        durationDays:
                            cycle === "month"
                                ? Number(planData.durationDays || 30)
                                : 0,

                        durationMonths:
                            cycle === "year"
                                ? 12
                                : 0,

                        allowDowngrade: false,
                        cycle
                    }
                );
            }
            // =================================================
            // 6. GET LEDGER TRANSACTION ID
            // =================================================
            let walletTransactionId = null;

            if (amountToDebit > 0) {
                const [transactionRows] = await conn.query(
                    `SELECT id
                    FROM reward_transactions
                    WHERE idempotency_key = ?
                    LIMIT 1`,
                    [idempotencyKey]
                );

                if (!transactionRows.length) {
                    throw new Error(
                        "PLAN_EXCHANGE_LEDGER_TRANSACTION_NOT_FOUND"
                    );
                }

                walletTransactionId = transactionRows[0].id;
            }

            // =================================================
            // 7. SAVE EXCHANGE HISTORY
            // =================================================
            const metadata = JSON.stringify({
                exchangeReference,
                plan,
                cycle,

                price,

                previousPlan,
                previousCycle,

                walletTransactionId,

                debitTransactionId:
                    debitResult?.transactionId ||
                    debitResult?.id ||
                    null,

                upgradeQuote: upgradeQuote
                    ? {
                        vipPrice: upgradeQuote.vipPrice,
                        totalProCredit: upgradeQuote.totalProCredit,
                        appliedProCredit: upgradeQuote.appliedProCredit,
                        amountDue: upgradeQuote.amountDue,
                        currentExpireMs: upgradeQuote.currentExpireMs,
                        calculatedAt: upgradeQuote.calculatedAt,
                        transactions: upgradeQuote.transactions
                    }
                    : null
            });

            const [historyResult] = await conn.query(
                `INSERT INTO user_plan_exchanges (
                    user_id,
                    previous_plan,
                    new_plan,
                    previous_cycle,
                    new_cycle,
                    previous_expire_at,
                    new_expire_at,
                    credits_amount,
                    currency,
                    wallet_transaction_id,
                    idempotency_key,
                    status,
                    metadata
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'VND', ?, ?, 'completed', ?)`,
                [
                    userId,
                    previousPlan,
                    plan,
                    previousCycle,
                    cycle,
                    previousExpireAt,
                    planResult.expireAt,
                    String(amountToDebit),
                    walletTransactionId,
                    idempotencyKey,
                    metadata
                ]
            );

            // =================================================
            // 8. READ FINAL BALANCE
            // =================================================

            const balance = await getWalletBalance(
                conn,
                userId
            );

            // =================================================
            // 9. COMMIT
            // =================================================

            await conn.commit();
            transactionStarted = false;

            return res.json({
                success: true,
                duplicate: false,

                exchangeId: historyResult.insertId,

                plan,
                cycle,

                previousPlan,
                previousCycle,

                creditsAmount: String(amountToDebit),

                vipPrice: isProToVipUpgrade ? price : null,

                proCredit: upgradeQuote
                    ? upgradeQuote.appliedProCredit
                    : 0,

                totalProCredit: upgradeQuote
                    ? upgradeQuote.totalProCredit
                    : 0,
                balance,

                walletTransactionId,

                startDate: planResult.planStartDate,
                expireAt: planResult.expireAt
            });

        } catch (err) {
            if (conn && transactionStarted) {
                try {
                    await conn.rollback();
                } catch (rollbackError) {
                    console.error(
                        "PLAN EXCHANGE ROLLBACK ERROR:",
                        rollbackError
                    );
                }
            }

            const code = getErrorCode(err);
            const status = getHttpStatus(code);

            if (status === 500) {
                console.error(
                    "PLAN EXCHANGE ERROR:",
                    err
                );
            }

            return res.status(status).json({
                success: false,
                error: code
            });

        } finally {
            if (conn) {
                conn.release();
            }
        }
    }
);

module.exports = router;
