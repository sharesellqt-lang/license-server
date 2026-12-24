
"use strict";

const express = require("express");
const router = express.Router();

const db = require("../db");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const auth = require("../middleware/auth");
const requireAdmin = require("../middleware/requireAdmin");
const requirePermission = require("../middleware/requirePermission");

const planService = require("../services/planService");

const {
    getPlanPrice
} = require("./plans");

// =====================================================
// JWT TOKEN GENERATOR
// =====================================================

const SECRET = process.env.JWT_SECRET;

if (!SECRET) {
    throw new Error("JWT_SECRET is not configured");
}

// =====================================================
// ADMIN AUTH
// =====================================================

async function adminAuth(req, res, next) {
    try {
        const authHeader = req.headers.authorization;

        if (!authHeader?.startsWith("Bearer ")) {
            return res.status(401).json({
                error: "Unauthorized"
            });
        }

        const token = authHeader.slice(7).trim();
        const decoded = jwt.verify(token, SECRET);

        if (!decoded.adminId) {
            return res.status(403).json({
                error: "Admin token required"
            });
        }

        const [rows] = await db.query(
            `SELECT id
             FROM admin
             WHERE id = ?
             LIMIT 1`,
            [decoded.adminId]
        );

        if (!rows.length) {
            return res.status(401).json({
                error: "Admin account not found"
            });
        }

        req.adminId = rows[0].id;

        next();

    } catch (err) {
        if (
            err.name === "JsonWebTokenError" ||
            err.name === "TokenExpiredError"
        ) {
            return res.status(401).json({
                error: "Invalid or expired token"
            });
        }

        console.error("ADMIN AUTH ERROR:", err.message);

        return res.status(500).json({
            error: "Admin authentication failed"
        });
    }
}

// =====================================================
// ENGLISH LEARNING CMS
// =====================================================

const createEnglishLearningAdminRouter =
    require("./admin.english-learning");

router.use(
    "/english-learning",
    adminAuth,
    requirePermission("lessons:manage"),
    createEnglishLearningAdminRouter((req, res, next) => next())
);

// =====================================================
// ADMIN TOKEN
// =====================================================

function generateToken(adminId) {
    return jwt.sign(
        { adminId },
        SECRET,
        { expiresIn: "8h" }
    );
}

// =====================================================
// ADMIN LOGIN
// =====================================================

router.post("/login", async (req, res) => {
    try {
        const { username, password } = req.body || {};

        if (
            typeof username !== "string" ||
            typeof password !== "string" ||
            !username.trim() ||
            !password
        ) {
            return res.status(400).json({
                success: false,
                message: "Username and password are required"
            });
        }

        const [rows] = await db.query(
            `SELECT *
             FROM admin
             WHERE username = ?`,
            [username]
        );

        if (!rows.length) {
            return res.status(401).json({
                success: false,
                message: "Invalid credentials"
            });
        }

        const admin = rows[0];

        const match = await bcrypt.compare(
            password,
            admin.password_hash
        );

        if (!match) {
            return res.status(401).json({
                success: false,
                message: "Invalid credentials"
            });
        }

        const token = generateToken(admin.id);

        return res.json({
            success: true,
            token
        });

    } catch (err) {
        console.error("ADMIN LOGIN ERROR:", err);

        return res.status(500).json({
            success: false,
            message: "Login failed"
        });
    }
});

// =====================================================
// LIST USERS
// =====================================================

router.get(
    "/users",
    adminAuth,
    async (req, res) => {
        try {
            const [rows] = await db.query(
                `SELECT
                    id,
                    email,
                    plan,
                    expire_at,
                    created_at
                 FROM users
                 ORDER BY id DESC`
            );

            return res.json(rows);

        } catch (err) {
            console.error("ADMIN LIST USERS ERROR:", err);

            return res.status(500).json({
                error: "Load users failed"
            });
        }
    }
);

// =====================================================
// LIST PAYMENTS
// =====================================================

router.get(
    "/payments",
    adminAuth,
    async (req, res) => {
        try {
            const [rows] = await db.query(
                `SELECT
                    id,
                    user_id,
                    plan,
                    amount,
                    status,
                    transaction_id,
                    created_at,
                    paid_at
                 FROM payments
                 ORDER BY id DESC`
            );

            return res.json(rows);

        } catch (err) {
            console.error("ADMIN LIST PAYMENTS ERROR:", err);

            return res.status(500).json({
                error: "Load payments failed"
            });
        }
    }
);

// =====================================================
// APPROVE PAYMENT
// =====================================================

router.post(
    "/payments/:id/approve",
    adminAuth,
    async (req, res) => {
        let connection;

        try {
            const paymentId = Number(req.params.id);

            if (
                !Number.isInteger(paymentId) ||
                paymentId <= 0
            ) {
                return res.status(400).json({
                    error: "Invalid payment ID"
                });
            }

            connection = await db.getConnection();

            await connection.beginTransaction();

            // =================================================
            // 1. LOCK PAYMENT
            // =================================================

            const [rows] = await connection.execute(
                `SELECT *
                 FROM payments
                 WHERE id = ?
                 LIMIT 1
                 FOR UPDATE`,
                [paymentId]
            );

            if (!rows.length) {
                await connection.rollback();

                return res.status(404).json({
                    error: "Payment not found"
                });
            }

            const payment = rows[0];

            // Chỉ cho phép Admin duyệt giao dịch Bank.
            if (
                String(payment.method || "").toLowerCase() !== "bank"
            ) {
                throw new Error("ADMIN_APPROVAL_BANK_ONLY");
            }

            // =================================================
            // 2. PREVENT DUPLICATE APPROVAL
            // =================================================

            if (
                payment.status === "paid" &&
                Number(payment.approved_by_admin) === 1
            ) {
                await connection.commit();

                return res.json({
                    success: true,
                    message: "Payment already processed",
                    duplicate: true
                });
            }

            if (
                !["pending", "pending_review"].includes(payment.status)
            ) {
                await connection.rollback();

                return res.status(409).json({
                    success: false,
                    error: "PAYMENT_NOT_PENDING"
                });
            }

            // =================================================
            // 3. VALIDATE PAYMENT DATA
            // =================================================

            const plan = String(payment.plan || "")
                .trim()
                .toLowerCase();

            const cycle = String(payment.cycle || "month")
                .trim()
                .toLowerCase();

            const paymentAmount = Number(payment.amount);

            if (
                !payment.user_id ||
                !["pro", "vip"].includes(plan) ||
                !["month", "year"].includes(cycle) ||
                !Number.isSafeInteger(paymentAmount) ||
                paymentAmount < 0
            ) {
                throw new Error("INVALID_PAYMENT_DATA");
            }

            // =================================================
            // 4. READ PAYMENT SNAPSHOT
            // =================================================

            let paymentSnapshot = {};

            if (payment.plan_snapshot) {
                try {
                    paymentSnapshot =
                        typeof payment.plan_snapshot === "object"
                            ? payment.plan_snapshot
                            : JSON.parse(payment.plan_snapshot);

                } catch {
                    throw new Error("INVALID_PAYMENT_SNAPSHOT");
                }
            }

            if (
                !paymentSnapshot ||
                typeof paymentSnapshot !== "object" ||
                Array.isArray(paymentSnapshot)
            ) {
                throw new Error("INVALID_PAYMENT_SNAPSHOT");
            }

            const paymentType = paymentSnapshot.type || "purchase";

            let planResult;

            // =================================================
            // 5. VALIDATE ZERO-AMOUNT PRO CREDIT PAYMENT
            // =================================================

            if (paymentAmount === 0) {
                const vipPrice = Number(paymentSnapshot.vipPrice);
                const totalProCredit = Number(
                    paymentSnapshot.totalProCredit
                );
                const appliedProCredit = Number(
                    paymentSnapshot.appliedProCredit
                );

                const validCreditUpgrade =
                    paymentType === "upgrade" &&
                    paymentSnapshot.fromPlan === "pro" &&
                    paymentSnapshot.toPlan === "vip" &&
                    paymentSnapshot.paidByProCredit === true &&
                    paymentSnapshot.requiresAdminApproval === true &&
                    Number.isSafeInteger(vipPrice) &&
                    Number.isSafeInteger(totalProCredit) &&
                    Number.isSafeInteger(appliedProCredit) &&
                    vipPrice > 0 &&
                    totalProCredit >= vipPrice &&
                    appliedProCredit === vipPrice;

                if (!validCreditUpgrade) {
                    throw new Error("INVALID_ZERO_AMOUNT_PAYMENT");
                }
            }

            // =================================================
            // 6. APPLY CORRECT PLAN OPERATION
            // =================================================

            if (paymentType === "upgrade") {
                if (
                    paymentSnapshot.fromPlan !== "pro" ||
                    paymentSnapshot.toPlan !== "vip" ||
                    plan !== "vip" ||
                    !Number.isSafeInteger(
                        Number(paymentSnapshot.originalExpireMs)
                    ) ||
                    Number(paymentSnapshot.originalExpireMs) <= 0
                ) {
                    throw new Error("INVALID_UPGRADE_PAYMENT");
                }

                // Giá VIP và PRO Credit phải khớp công thức Backend.
                const vipPrice = Number(paymentSnapshot.vipPrice);

                const totalProCredit = Number(
                    paymentSnapshot.totalProCredit
                );

                const appliedProCredit = Number(
                    paymentSnapshot.appliedProCredit
                );

                const expectedVipPrice = getPlanPrice("vip", cycle);

                if (
                    !Number.isSafeInteger(vipPrice) ||
                    !Number.isSafeInteger(totalProCredit) ||
                    !Number.isSafeInteger(appliedProCredit) ||
                    !Number.isSafeInteger(expectedVipPrice) ||
                    vipPrice !== expectedVipPrice ||
                    vipPrice <= 0 ||
                    totalProCredit < 0 ||
                    appliedProCredit < 0 ||
                    appliedProCredit > vipPrice ||
                    appliedProCredit !== Math.min(
                        totalProCredit,
                        vipPrice
                    ) ||
                    paymentAmount !== vipPrice - appliedProCredit
                ) {
                    throw new Error("INVALID_UPGRADE_QUOTE");
                }

                planResult = await planService.upgradePlan(
                    connection,
                    {
                        userId: payment.user_id,
                        cycle,
                        expectedExpireMs:
                            Number(paymentSnapshot.originalExpireMs)
                    }
                );

            } else if (
                paymentType === "purchase" ||
                paymentType === "renewal"
            ) {
                planResult = await planService.applyPlan(
                    connection,
                    {
                        userId: payment.user_id,
                        plan,

                        durationMonths:
                            cycle === "year" ? 12 : 1,

                        durationDays: 0,
                        cycle,
                        allowDowngrade: false
                    }
                );

            } else {
                throw new Error("INVALID_PAYMENT_TYPE");
            }

            // =================================================
            // 7. PRESERVE ORIGINAL CALCULATION SNAPSHOT
            // =================================================

            const planSnapshot = JSON.stringify({
                ...paymentSnapshot,

                type: paymentType,
                plan,
                cycle,

                paymentId: payment.id,
                amount: paymentAmount,

                source: "admin_approval",
                approvedBy: req.adminId,

                planBefore: planResult.planBefore,
                planAfter: planResult.planAfter,

                previousExpireAt:
                    planResult.previousExpireAt || null,

                planStartDate:
                    planResult.planStartDate || null,

                expireAt: planResult.expireAt
            });

            // =================================================
            // 8. UPDATE PAYMENT
            // =================================================

            const [updateResult] = await connection.execute(
                `UPDATE payments
                 SET status = 'paid',
                     approved_by_admin = 1,
                     paid_at = NOW(),
                     plan_start_date = ?,
                     expire_at = ?,
                     plan_snapshot = ?
                 WHERE id = ?
                   AND status IN ('pending', 'pending_review')`,
                [
                    planResult.planStartDate || null,
                    planResult.expireAt,
                    planSnapshot,
                    paymentId
                ]
            );

            if (!updateResult.affectedRows) {
                throw new Error("PAYMENT_UPDATE_FAILED");
            }

            // =================================================
            // 9. RECORD FIRST-PURCHASE REFERRAL ATTRIBUTION
            // =================================================

            if (
                paymentType === "purchase" &&
                paymentAmount > 0
            ) {
                // Lock referral relation of the buyer.
                const [referralRows] = await connection.execute(
                    `SELECT *
                     FROM reward_referrals
                     WHERE referred_user_id = ?
                       AND status = 'pending'
                       AND first_purchase_payment_id IS NULL
                     LIMIT 1
                     FOR UPDATE`,
                    [payment.user_id]
                );

                if (referralRows.length) {
                    const referral = referralRows[0];

                    // Read referral reward rule.
                    const [ruleRows] = await connection.execute(
                        `SELECT enabled, credits, config
                         FROM reward_rules
                         WHERE rule_key = 'referral_first_purchase'
                         LIMIT 1
                         FOR UPDATE`
                    );

                    if (!ruleRows.length) {
                        throw new Error(
                            "REFERRAL_REWARD_RULE_NOT_FOUND"
                        );
                    }

                    const rule = ruleRows[0];

                    let ruleConfig = {};

                    try {
                        ruleConfig =
                            typeof rule.config === "object"
                                ? rule.config
                                : JSON.parse(rule.config || "{}");

                    } catch {
                        throw new Error(
                            "INVALID_REFERRAL_REWARD_CONFIG"
                        );
                    }

                    // Get reward credits according to purchased plan.
                    const planCredits = ruleConfig.plan_credits || {};

                    const configuredCredits = Number(
                        planCredits[plan] || 0
                    );

                    const credits =
                        Number.isSafeInteger(configuredCredits) &&
                        configuredCredits > 0
                            ? configuredCredits
                            : 0;

                    const enabled = Number(rule.enabled) === 1;

                    const waitDays = Math.max(
                        0,
                        Math.min(
                            365,
                            Math.floor(
                                Number(ruleConfig.wait_days) || 0
                            )
                        )
                    );

                    const rewardActive = enabled && credits > 0;

                    const attributionStatus = !rewardActive
                        ? "cancelled"
                        : waitDays > 0
                            ? "waiting"
                            : "eligible";

                    const eligibleAt = rewardActive
                        ? "DATE_ADD(NOW(), INTERVAL ? DAY)"
                        : "NULL";

                    // Create attribution record.
                    await connection.execute(
                        `INSERT INTO reward_attributions (
                            payment_id,
                            source_type,
                            referral_id,
                            referrer_user_id,
                            referred_user_id,
                            status,
                            reward_credits,
                            wait_days,
                            eligible_at,
                            metadata
                        ) VALUES (
                            ?, 'referral', ?, ?, ?, ?, ?, ?,
                            ${eligibleAt}, ?
                        )`,
                        [
                            paymentId,
                            referral.id,
                            referral.referrer_user_id,
                            referral.referred_user_id,
                            attributionStatus,
                            rewardActive ? credits : 0,
                            waitDays,

                            ...(rewardActive ? [waitDays] : []),

                            JSON.stringify({
                                rule_key: "referral_first_purchase",
                                rule_enabled: enabled,

                                purchase_policy:
                                    ruleConfig.purchase_policy || null,

                                payment_type: paymentType,
                                payment_plan: plan,
                                payment_cycle: cycle,
                                payment_amount: paymentAmount,

                                reward_credits:
                                    rewardActive ? credits : 0,

                                wait_days: waitDays,

                                reason: rewardActive
                                    ? null
                                    : "reward_rule_disabled_or_zero_plan_credits"
                            })
                        ]
                    );

                    // Mark the referred user's first purchase.
                    const [referralUpdate] = await connection.execute(
                        `UPDATE reward_referrals
                         SET first_purchase_payment_id = ?,
                             status = ?,
                             qualified_at = NOW(),
                             rejection_reason = ?
                         WHERE id = ?
                           AND first_purchase_payment_id IS NULL`,
                        [
                            paymentId,

                            rewardActive
                                ? "qualified"
                                : "rejected",

                            rewardActive
                                ? null
                                : "Reward rule disabled or plan credits not configured",

                            referral.id
                        ]
                    );

                    if (!referralUpdate.affectedRows) {
                        throw new Error(
                            "REFERRAL_FIRST_PURCHASE_UPDATE_FAILED"
                        );
                    }

                    console.log(
                        "REFERRAL ATTRIBUTION RECORDED:",
                        {
                            paymentId,
                            referralId: referral.id,
                            referrerUserId: referral.referrer_user_id,
                            referredUserId: referral.referred_user_id,
                            plan,
                            status: attributionStatus,
                            credits: rewardActive ? credits : 0,
                            waitDays
                        }
                    );
                }
            }

            // =================================================
            // 10. COMMIT
            // =================================================

            await connection.commit();

            console.log("ADMIN PAYMENT APPROVED:", {
                paymentId,
                userId: payment.user_id,
                adminId: req.adminId,
                paymentType,
                plan: planResult.planAfter,
                cycle,
                expireAt: planResult.expireAt
            });

            return res.json({
                success: true,
                message: "Payment approved",

                paymentId,
                paymentType,

                plan: planResult.planAfter,
                expireAt: planResult.expireAt
            });

        } catch (err) {
            if (connection) {
                try {
                    await connection.rollback();

                } catch (rollbackError) {
                    console.error(
                        "APPROVE ROLLBACK ERROR:",
                        rollbackError.message
                    );
                }
            }

            console.error("APPROVE PAYMENT ERROR:", err);

            const clientErrors = [
                "INVALID_PAYMENT_DATA",
                "INVALID_PAYMENT_SNAPSHOT",
                "INVALID_UPGRADE_PAYMENT",
                "INVALID_PAYMENT_TYPE",
                "INVALID_UPGRADE_QUOTE",
                "INVALID_ZERO_AMOUNT_PAYMENT",
                "ADMIN_APPROVAL_BANK_ONLY",

                "PLAN_DOWNGRADE_NOT_ALLOWED",
                "UPGRADE_SOURCE_PLAN_INVALID",
                "PLAN_EXPIRED",
                "UPGRADE_CYCLE_MISMATCH",
                "UPGRADE_QUOTE_EXPIRED",
                "USER_NOT_FOUND"
            ];

            const code = err.code || err.message || "UNKNOWN_ERROR";

            return res.status(
                clientErrors.includes(code) ? 400 : 500
            ).json({
                success: false,
                error: "Approve failed",
                code
            });

        } finally {
            if (connection) {
                connection.release();
            }
        }
    }
);

// =====================================================
// REJECT PAYMENT
// =====================================================

router.post(
    "/payments/:id/reject",
    adminAuth,
    async (req, res) => {
        try {
            const paymentId = Number(req.params.id);

            if (
                !Number.isInteger(paymentId) ||
                paymentId <= 0
            ) {
                return res.status(400).json({
                    success: false,
                    error: "INVALID_PAYMENT_ID"
                });
            }

            const [result] = await db.execute(
                `UPDATE payments
                 SET status = 'rejected'
                 WHERE id = ?
                   AND status IN ('pending', 'pending_review')
                   AND approved_by_admin = 0`,
                [paymentId]
            );

            if (!result.affectedRows) {
                return res.status(409).json({
                    success: false,
                    error: "PAYMENT_NOT_PENDING"
                });
            }

            return res.json({
                success: true,
                message: "Payment rejected",
                paymentId
            });

        } catch (err) {
            console.error("REJECT PAYMENT ERROR:", err);

            return res.status(500).json({
                success: false,
                error: "REJECT_PAYMENT_FAILED"
            });
        }
    }
);

// =====================================================
// SET PLAN
// =====================================================

router.post(
    "/set-plan",
    adminAuth,
    async (req, res) => {
        try {
            const {
                userId,
                plan,
                days
            } = req.body;

            const expireAt = new Date(
                Date.now() +
                (
                    Number(days || 30) *
                    24 *
                    60 *
                    60 *
                    1000
                )
            );

            await db.query(
                `UPDATE users
                 SET plan = ?,
                     expire_at = ?
                 WHERE id = ?`,
                [
                    plan,
                    expireAt,
                    userId
                ]
            );

            return res.json({
                success: true
            });

        } catch (err) {
            console.error("SET PLAN ERROR:", err);

            return res.status(500).json({
                error: "Set plan failed"
            });
        }
    }
);

// =====================================================
// EXPORT ROUTER
// =====================================================

module.exports = router;
