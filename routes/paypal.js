
"use strict";

/*
 * TOOLS HUB — PAYPAL PAYMENT ROUTES
 *
 * Chức năng:
 * - Tạo PayPal Order cho PRO/VIP.
 * - Quy đổi VND sang USD và lưu tỷ giá.
 * - Xác minh Capture trực tiếp với PayPal.
 * - Kích hoạt gói sau khi thanh toán được xác minh.
 * - Ghi nhận referral cho lần mua đầu tiên.
 * - Chống xử lý Capture trùng.
 *
 * Quan hệ:
 * - middleware/auth.js
 * - services/paypal.service.js
 * - services/paymentExchangeRate.service.js
 * - services/planService.js
 * - services/planUpgradeQuote.service.js
 * - routes/plans.js
 *
 * Lưu ý:
 * - Không sử dụng Admin approval cho PayPal.
 * - payments.amount luôn lưu VND.
 * - Không nhận giá tiền hoặc userId từ frontend để tính thanh toán.
 */

const express = require("express");
const router = express.Router();

const db = require("../db");
const auth = require("../middleware/auth");

const planService = require("../services/planService");

const {
    getPlan,
    getPlanPrice
} = require("./plans");

const {
    getPlanUpgradeQuote
} = require("../services/planUpgradeQuote.service");

const {
    convertVndToUsd
} = require("../services/paymentExchangeRate.service");

const paypalService = require("../services/paypal.service");

/* Đọc và xác thực plan_snapshot. */
function parseSnapshot(value) {
    if (!value) {
        throw new Error("INVALID_PAYMENT_SNAPSHOT");
    }

    let snapshot = value;

    if (typeof value === "string") {
        try {
            snapshot = JSON.parse(value);
        } catch {
            throw new Error("INVALID_PAYMENT_SNAPSHOT");
        }
    }

    if (
        !snapshot ||
        typeof snapshot !== "object" ||
        Array.isArray(snapshot)
    ) {
        throw new Error("INVALID_PAYMENT_SNAPSHOT");
    }

    return snapshot;
}

/* Tạo snapshot nâng cấp từ báo giá PRO credit chung. */
function buildUpgradeSnapshot(quote) {
    const transactions = quote.transactions || [];

    const totalPaid = transactions.reduce(
        (sum, item) => sum + Number(item.amount),
        0
    );

    const totalDurationMs = transactions.reduce(
        (sum, item) => sum + (
            Number(item.expireMs) - Number(item.startMs)
        ),
        0
    );

    const planStartMs = transactions.length
        ? Math.min(...transactions.map(item => Number(item.startMs)))
        : null;

    const vipPrice = Number(quote.vipPrice);
    const originalProCredit = Number(quote.totalProCredit);
    const appliedProCredit = Number(quote.appliedProCredit);
    const amount = Number(quote.amountDue);

    if (
        !Number.isSafeInteger(vipPrice) ||
        !Number.isSafeInteger(originalProCredit) ||
        !Number.isSafeInteger(appliedProCredit) ||
        !Number.isSafeInteger(amount) ||
        !Number.isSafeInteger(totalPaid) ||
        !Number.isFinite(totalDurationMs) ||
        !Number.isSafeInteger(quote.currentExpireMs)
    ) {
        throw new Error("INVALID_UPGRADE_QUOTE");
    }

    return {
        type: "upgrade",
        fromPlan: "pro",
        toPlan: "vip",
        cycle: quote.cycle,

        amount,
        vipPrice,

        originalProPaid: totalPaid,
        originalProCredit,
        totalProCredit: originalProCredit,
        appliedProCredit,

        unusedProCredit: Math.max(
            0,
            originalProCredit - vipPrice
        ),

        originalProDurationMs: totalDurationMs,
        originalPlanStartMs: planStartMs,
        originalExpireMs: quote.currentExpireMs,

        quoteCreatedAtMs: quote.calculatedAt,

        paymentCount: transactions.length,

        paymentDetails: transactions.map(item => ({
            source: item.source,
            paymentId: item.source === "bank"
                ? Number(item.id)
                : null,
            exchangeId: item.source === "credits"
                ? Number(item.id)
                : null,
            paid: Number(item.amount),
            startMs: item.startMs,
            endMs: item.expireMs,
            credit: Number(item.remainingValue)
        }))
    };
}

/* Ghi nhận referral giống quy tắc Admin approval hiện tại. */
async function recordFirstPurchaseReferral(
    connection,
    payment
) {
    const paymentType = payment.paymentType;
    const paymentAmount = Number(payment.amount);
    const plan = payment.plan;
    const cycle = payment.cycle;
    const paymentId = Number(payment.paymentId);

    if (
        paymentType !== "purchase" ||
        paymentAmount <= 0
    ) {
        return;
    }

    const [referralRows] = await connection.execute(
        `SELECT *
         FROM reward_referrals
         WHERE referred_user_id = ?
           AND status = 'pending'
           AND first_purchase_payment_id IS NULL
         LIMIT 1
         FOR UPDATE`,
        [payment.userId]
    );

    if (!referralRows.length) {
        return;
    }

    const referral = referralRows[0];

    const [ruleRows] = await connection.execute(
        `SELECT enabled, credits, config
         FROM reward_rules
         WHERE rule_key = 'referral_first_purchase'
         LIMIT 1
         FOR UPDATE`
    );

    if (!ruleRows.length) {
        throw new Error("REFERRAL_REWARD_RULE_NOT_FOUND");
    }

    const rule = ruleRows[0];

    let ruleConfig = {};

    try {
        ruleConfig = typeof rule.config === "object"
            ? rule.config
            : JSON.parse(rule.config || "{}");
    } catch {
        throw new Error("INVALID_REFERRAL_REWARD_CONFIG");
    }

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
            Math.floor(Number(ruleConfig.wait_days) || 0)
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

    const attributionParams = [
        paymentId,
        referral.id,
        referral.referrer_user_id,
        referral.referred_user_id,
        attributionStatus,
        rewardActive ? credits : 0,
        waitDays
    ];

    if (rewardActive) {
        attributionParams.push(waitDays);
    }

    attributionParams.push(
        JSON.stringify({
            rule_key: "referral_first_purchase",
            rule_enabled: enabled,

            purchase_policy:
                ruleConfig.purchase_policy || null,

            payment_type: paymentType,
            payment_method: "paypal",
            payment_plan: plan,
            payment_cycle: cycle,
            payment_amount: paymentAmount,

            reward_credits: rewardActive ? credits : 0,
            wait_days: waitDays,

            reason: rewardActive
                ? null
                : "reward_rule_disabled_or_zero_plan_credits"
        })
    );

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
        attributionParams
    );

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
            rewardActive ? "qualified" : "rejected",
            rewardActive
                ? null
                : "Reward rule disabled or plan credits not configured",
            referral.id
        ]
    );

    if (!referralUpdate.affectedRows) {
        throw new Error("REFERRAL_FIRST_PURCHASE_UPDATE_FAILED");
    }

    console.log("PAYPAL REFERRAL ATTRIBUTION:", {
        paymentId,
        referralId: referral.id,
        referrerUserId: referral.referrer_user_id,
        referredUserId: referral.referred_user_id,
        plan,
        status: attributionStatus,
        credits: rewardActive ? credits : 0,
        waitDays
    });
}

/* Kiểm tra payment và snapshot trước khi kích hoạt gói. */
function validatePayment(payment) {
    const plan = String(payment.plan || "")
        .trim()
        .toLowerCase();

    const cycle = String(payment.cycle || "month")
        .trim()
        .toLowerCase();

    const amount = Number(payment.amount);

    if (
        !payment.user_id ||
        !["pro", "vip"].includes(plan) ||
        !["month", "year"].includes(cycle) ||
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        String(payment.method || "").toLowerCase() !== "paypal" ||
        String(payment.currency || "").toUpperCase() !== "USD"
    ) {
        throw new Error("INVALID_PAYMENT_DATA");
    }

    return {
        plan,
        cycle,
        amount,
        snapshot: parseSnapshot(payment.plan_snapshot)
    };
}

/* Xác minh giá và loại giao dịch trước khi kích hoạt. */

/* Xác minh giá và loại giao dịch trước khi kích hoạt gói. */
async function activateVerifiedPayment(
    connection,
    payment,
    validated,
    captureId
) {
    const {
        plan,
        cycle,
        amount,
        snapshot
    } = validated;

    const paymentType = snapshot.type || "purchase";

    if (
        !["purchase", "renewal", "upgrade"].includes(paymentType)
    ) {
        throw new Error("INVALID_PAYMENT_TYPE");
    }

    if (
        !captureId ||
        typeof captureId !== "string"
    ) {
        throw new Error("PAYPAL_CAPTURE_INVALID");
    }

    let planResult;

    if (paymentType === "upgrade") {
        const vipPrice = Number(snapshot.vipPrice);
        const totalProCredit = Number(snapshot.totalProCredit);
        const appliedProCredit = Number(snapshot.appliedProCredit);

        const expectedVipPrice = getPlanPrice("vip", cycle);
        const expectedExpireMs = Number(snapshot.originalExpireMs);

        if (
            snapshot.fromPlan !== "pro" ||
            snapshot.toPlan !== "vip" ||
            plan !== "vip" ||
            !Number.isSafeInteger(expectedExpireMs) ||
            expectedExpireMs <= 0 ||
            !Number.isSafeInteger(vipPrice) ||
            !Number.isSafeInteger(totalProCredit) ||
            !Number.isSafeInteger(appliedProCredit) ||
            vipPrice !== expectedVipPrice ||
            totalProCredit < 0 ||
            appliedProCredit !== Math.min(totalProCredit, vipPrice) ||
            amount !== vipPrice - appliedProCredit
        ) {
            throw new Error("INVALID_UPGRADE_QUOTE");
        }

        if (amount === 0) {
            throw new Error("PAYPAL_ZERO_AMOUNT_NOT_ALLOWED");
        }

        planResult = await planService.upgradePlan(
            connection,
            {
                userId: payment.user_id,
                cycle,
                expectedExpireMs
            }
        );

    } else {
        const expectedAmount = getPlanPrice(plan, cycle);

        if (
            amount !== expectedAmount ||
            snapshot.plan !== plan ||
            snapshot.cycle !== cycle
        ) {
            throw new Error("INVALID_PAYMENT_AMOUNT");
        }

        planResult = await planService.applyPlan(
            connection,
            {
                userId: payment.user_id,
                plan,
                durationMonths: cycle === "year" ? 12 : 1,
                durationDays: 0,
                cycle,
                allowDowngrade: false
            }
        );
    }

    const updatedSnapshot = JSON.stringify({
        ...snapshot,

        type: paymentType,
        plan,
        cycle,

        paymentId: Number(payment.id),
        amount,

        source: "paypal_capture",
        paypalCaptureId: captureId,

        planBefore: planResult.planBefore,
        planAfter: planResult.planAfter,

        previousExpireAt:
            planResult.previousExpireAt || null,

        planStartDate:
            planResult.planStartDate || null,

        expireAt: planResult.expireAt
    });

    /*
     * Lưu Capture ID và kích hoạt payment trong cùng một UPDATE.
     * Không cập nhật Capture ID riêng trước hàm này.
     */
    const [updateResult] = await connection.execute(
        `UPDATE payments
         SET status = 'paid',
             paypal_capture_id = ?,
             paid_at = NOW(),
             verified_at = NOW(),
             plan_start_date = ?,
             expire_at = ?,
             plan_snapshot = ?
         WHERE id = ?
           AND method = 'paypal'
           AND status IN ('pending', 'pending_review')
           AND paypal_order_id = ?
           AND paypal_capture_id IS NULL`,
        [
            captureId,
            planResult.planStartDate || null,
            planResult.expireAt,
            updatedSnapshot,
            payment.id,
            payment.paypal_order_id
        ]
    );

    if (!updateResult.affectedRows) {
        throw new Error("PAYPAL_PAYMENT_UPDATE_FAILED");
    }

    await recordFirstPurchaseReferral(
        connection,
        {
            paymentId: payment.id,
            userId: payment.user_id,
            paymentType,
            amount,
            plan,
            cycle
        }
    );

    return {
        plan: planResult.planAfter,
        expireAt: planResult.expireAt,
        paymentType
    };
}

/*
 * Chức năng: Quy đổi VND sang USD để hiển thị giá dự kiến trên Checkout.
 * Quan hệ: Sử dụng paymentExchangeRate.service.js.
 * Sử dụng: POST /paypal/preview-amount.
 * Lưu ý: Không tạo payment và không sử dụng số tiền này để Capture.
 */
router.post("/paypal/preview-amount", auth, async (req, res) => {
    try {
        const amountVnd = Number(req.body?.amountVnd);

        if (
            !Number.isSafeInteger(amountVnd) ||
            amountVnd <= 0
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid VND amount",
                code: "INVALID_VND_AMOUNT"
            });
        }

        const conversion = await convertVndToUsd(amountVnd);

        if (
            !conversion ||
            conversion.currency !== "USD" ||
            !/^\d+\.\d{2}$/.test(String(conversion.amountUsd)) ||
            Number(conversion.amountUsd) <= 0
        ) {
            throw new Error("INVALID_EXCHANGE_RATE");
        }

        return res.json({
            success: true,
            amountVnd: conversion.amountVnd,
            amountUsd: conversion.amountUsd,
            currency: "USD",
            exchangeRate: conversion.exchangeRate,
            exchangeRateDate: conversion.exchangeRateDate
        });

    } catch (err) {
        const messages = {
            INVALID_VND_AMOUNT: [400, "Invalid VND amount"],
            INVALID_EXCHANGE_RATE: [503, "Exchange rate unavailable or invalid"],
            EXCHANGE_RATE_UNAVAILABLE: [503, "Exchange rate service unavailable"],
            EXCHANGE_RATE_TIMEOUT: [503, "Exchange rate request timed out"],
            EXCHANGE_RATE_PROVIDER_ERROR: [503, "Exchange rate provider error"],
            INVALID_EXCHANGE_RATE_RESPONSE: [503, "Invalid exchange rate response"]
        };

        const [status, message] = messages[err.message] || [
            500,
            "Unable to calculate PayPal preview amount"
        ];

        console.error("PAYPAL PREVIEW AMOUNT ERROR:", err);

        return res.status(status).json({
            success: false,
            error: message,
            code: err.message || "PAYPAL_PREVIEW_FAILED"
        });
    }
});

// =====================================================
// CREATE PAYPAL ORDER
// =====================================================

router.post("/paypal/create-order", auth, async (req, res) => {
    let connection;
    let paymentId = null;

    try {
        const userId = Number(req.user?.id);

        const planKey = String(req.body?.plan || "")
            .trim()
            .toLowerCase();

        const cycle = String(req.body?.cycle || "month")
            .trim()
            .toLowerCase();

        if (!Number.isSafeInteger(userId) || userId <= 0) {
            return res.status(401).json({
                error: "Invalid user"
            });
        }

        const planData = getPlan(planKey);

        if (
            !planData ||
            !["pro", "vip"].includes(planKey)
        ) {
            return res.status(400).json({
                error: "Invalid plan"
            });
        }

        if (
            !["month", "year"].includes(cycle) ||
            !Array.isArray(planData.cycles) ||
            !planData.cycles.includes(cycle)
        ) {
            return res.status(400).json({
                error: "Invalid payment cycle"
            });
        }

        connection = await db.getConnection();
        await connection.beginTransaction();

        const [users] = await connection.execute(
            `SELECT
                id,
                plan,
                cycle,
                expire_at,
                (expire_at > NOW()) AS is_active
             FROM users
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [userId]
        );

        if (!users.length) {
            throw new Error("USER_NOT_FOUND");
        }

        const user = users[0];

        const currentPlan = String(user.plan || "free")
            .trim()
            .toLowerCase();

        const isActive = Boolean(user.is_active);

        if (
            isActive &&
            currentPlan === "vip" &&
            planKey === "pro"
        ) {
            throw new Error("VIP_TO_PRO_NOT_ALLOWED");
        }

        let paymentType = "purchase";
        let amount = getPlanPrice(planKey, cycle);

        let snapshot = {
            type: "purchase",
            plan: planKey,
            cycle,
            amount
        };

        if (
            isActive &&
            currentPlan === "pro" &&
            planKey === "pro"
        ) {
            paymentType = "renewal";
            snapshot.type = "renewal";

        } else if (
            isActive &&
            currentPlan === "vip" &&
            planKey === "vip"
        ) {
            paymentType = "renewal";
            snapshot.type = "renewal";

        } else if (
            isActive &&
            currentPlan === "pro" &&
            planKey === "vip"
        ) {
            const currentCycle = String(user.cycle || "month")
                .trim()
                .toLowerCase();

            if (cycle !== currentCycle) {
                throw new Error("UPGRADE_CYCLE_MISMATCH");
            }

            const quote = await getPlanUpgradeQuote(
                connection,
                {
                    userId,
                    cycle,
                    vipPrice: getPlanPrice("vip", cycle)
                }
            );

            snapshot = buildUpgradeSnapshot(quote);
            amount = snapshot.amount;
            paymentType = "upgrade";
        } else if (isActive && currentPlan !== "free") {
            throw new Error("UNSUPPORTED_PLAN_CHANGE");
        }

        if (
            !Number.isSafeInteger(amount) ||
            amount <= 0
        ) {
            throw new Error(
                amount === 0
                    ? "PAYPAL_ZERO_AMOUNT_NOT_ALLOWED"
                    : "INVALID_PAYMENT_AMOUNT"
            );
        }

        const conversion = await convertVndToUsd(amount);

        if (
            !conversion ||
            conversion.currency !== "USD" ||
            !/^\d+\.\d{2}$/.test(String(conversion.amountUsd)) ||
            Number(conversion.amountUsd) <= 0
        ) {
            throw new Error("INVALID_EXCHANGE_RATE");
        }

        /*
         * Hủy các PayPal Order cũ chưa thanh toán
         * cùng loại gói để tránh sử dụng báo giá cũ.
         */
        await connection.execute(
            `UPDATE payments
             SET status = 'cancelled'
             WHERE user_id = ?
               AND method = 'paypal'
               AND plan = ?
               AND cycle = ?
               AND status IN ('pending', 'pending_review')`,
            [userId, planKey, cycle]
        );

        const content = `PAYPAL_${userId}_${Date.now()}`;

        const [insertResult] = await connection.execute(
            `INSERT INTO payments (
                user_id,
                plan,
                amount,
                method,
                status,
                approved_by_admin,
                cycle,
                content,
                plan_snapshot,
                currency,
                amount_usd,
                exchange_rate,
                exchange_rate_date
            ) VALUES (
                ?, ?, ?, 'paypal', 'pending', 0, ?, ?, ?,
                'USD', ?, ?, ?
            )`,
            [
                userId,
                planKey,
                amount,
                cycle,
                content,
                JSON.stringify({
                    ...snapshot,
                    type: paymentType,
                    plan: planKey,
                    cycle,
                    amount,
                    currency: "USD",
                    amountUsd: conversion.amountUsd,
                    exchangeRate: conversion.exchangeRate,
                    exchangeRateDate: conversion.exchangeRateDate
                }),
                conversion.amountUsd,
                conversion.exchangeRate,
                conversion.exchangeRateDate
            ]
        );

        paymentId = Number(insertResult.insertId);

        await connection.commit();

        connection.release();
        connection = null;
        /*
         * Gọi PayPal sau khi đã commit payment.
         * Không giữ Database lock trong lúc gọi mạng.
         * Tạo URL quay về Checkout sau khi thanh toán hoặc hủy.
         */
        const checkoutUrl = new URL(
            process.env.PAYPAL_CHECKOUT_URL ||
            "https://sharesell.net/billing/checkout.html"
        );

        checkoutUrl.searchParams.set("plan", planKey);

        const returnUrl = new URL(checkoutUrl.toString());
        returnUrl.searchParams.set("paypal", "return");

        const cancelUrl = new URL(checkoutUrl.toString());
        cancelUrl.searchParams.set("paypal", "cancel");

        const order = await paypalService.createOrder({
            paymentId,
            amountUsd: conversion.amountUsd,
            description: `Tools Hub ${planKey.toUpperCase()} ${cycle}`,
            returnUrl: returnUrl.toString(),
            cancelUrl: cancelUrl.toString()
        });

        const [updateResult] = await db.execute(
            `UPDATE payments
             SET paypal_order_id = ?
             WHERE id = ?
               AND user_id = ?
               AND method = 'paypal'
               AND status = 'pending'
               AND paypal_order_id IS NULL`,
            [
                order.orderId,
                paymentId,
                userId
            ]
        );

        if (!updateResult.affectedRows) {
            throw new Error("PAYPAL_ORDER_SAVE_FAILED");
        }

        const approvalLink = order.links.find(
            item =>
                item.rel === "approve" ||
                item.rel === "payer-action"
        );

        if (!approvalLink?.href) {
            throw new Error("PAYPAL_APPROVAL_LINK_MISSING");
        }

        return res.json({
            success: true,
            paymentId,
            orderId: order.orderId,
            approvalUrl: approvalLink.href,
            plan: planKey,
            cycle,
            paymentType,
            amountVnd: amount,
            amountUsd: conversion.amountUsd,
            currency: "USD"
        });

    } catch (err) {
        if (connection) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error(
                    "PAYPAL CREATE ROLLBACK ERROR:",
                    rollbackError
                );
            }
        }

        if (paymentId) {
            try {
                await db.execute(
                    `UPDATE payments
                     SET status = 'cancelled'
                     WHERE id = ?
                       AND method = 'paypal'
                       AND status = 'pending'
                       AND paypal_order_id IS NULL`,
                    [paymentId]
                );
            } catch (updateError) {
                console.error(
                    "PAYPAL FAILED ORDER CLEANUP ERROR:",
                    updateError
                );
            }
        }

        const messages = {
            USER_NOT_FOUND: [404, "User not found"],
            VIP_TO_PRO_NOT_ALLOWED: [400, "VIP cannot be downgraded to PRO"],
            UPGRADE_CYCLE_MISMATCH: [400, "Upgrade cycle mismatch"],
            UNSUPPORTED_PLAN_CHANGE: [400, "Unsupported plan change"],
            PAYPAL_ZERO_AMOUNT_NOT_ALLOWED: [
                409,
                "PRO credit covers the full upgrade. Use the Credits upgrade flow."
            ],
            INVALID_UPGRADE_QUOTE: [400, "Invalid upgrade quote"],
            PRO_SUBSCRIPTION_EXPIRED: [400, "PRO subscription has expired"],
            USER_NOT_ON_PRO_PLAN: [400, "User is not currently on PRO"],
            PLAN_CYCLE_MISMATCH: [400, "PRO cycle mismatch"],
            PRO_HISTORY_NOT_FOUND: [400, "PRO transaction history not found"],
            PRO_HISTORY_CHAIN_INCOMPLETE: [400, "PRO transaction history incomplete"],
            PRO_HISTORY_CHAIN_AMBIGUOUS: [400, "PRO transaction history ambiguous"],
            INVALID_PRO_PAYMENT_HISTORY: [400, "Invalid PRO payment history"],
            INVALID_BANK_AMOUNT: [400, "Invalid Bank amount in PRO history"],
            INVALID_CREDITS_AMOUNT: [400, "Invalid Credits amount in PRO history"],
            INVALID_VND_AMOUNT: [400, "Invalid VND amount"],
            INVALID_EXCHANGE_RATE: [503, "Exchange rate unavailable or invalid"],
            EXCHANGE_RATE_UNAVAILABLE: [503, "Exchange rate service unavailable"]
        };

        const [status, message] = messages[err.message] || [
            500,
            "PayPal order creation failed"
        ];

        console.error("PAYPAL CREATE ORDER ERROR:", err);

        return res.status(status).json({
            success: false,
            error: message,
            code: err.message || "PAYPAL_CREATE_FAILED"
        });

    } finally {
        if (connection) {
            connection.release();
        }
    }
});

// =====================================================
// CAPTURE PAYPAL ORDER
// =====================================================

router.post("/paypal/capture-order", auth, async (req, res) => {
    let connection;

    try {
        const userId = Number(req.user?.id);
        const paymentId = Number(req.body?.paymentId);
        const orderId = String(req.body?.orderId || "").trim();

        if (!Number.isSafeInteger(userId) || userId <= 0) {
            return res.status(401).json({
                error: "Invalid user"
            });
        }

        if (
            !Number.isSafeInteger(paymentId) ||
            paymentId <= 0 ||
            !orderId
        ) {
            return res.status(400).json({
                error: "Invalid payment or Order ID"
            });
        }

        /*
         * Đọc payment trước để lấy Order ID và số tiền đã lưu.
         * Không tin số tiền gửi từ frontend.
         */
        const [initialRows] = await db.execute(
            `SELECT *
             FROM payments
             WHERE id = ?
               AND user_id = ?
               AND method = 'paypal'
             LIMIT 1`,
            [paymentId, userId]
        );

        if (!initialRows.length) {
            return res.status(404).json({
                success: false,
                error: "Payment not found"
            });
        }

        const initialPayment = initialRows[0];

        if (
            String(initialPayment.paypal_order_id || "") !== orderId
        ) {
            throw new Error("PAYPAL_ORDER_MISMATCH");
        }

        if (initialPayment.status === "paid") {
            return res.json({
                success: true,
                duplicate: true,
                paymentId,
                captureId: initialPayment.paypal_capture_id,
                message: "Payment already completed"
            });
        }

        if (
            !["pending", "pending_review"].includes(
                initialPayment.status
            )
        ) {
            throw new Error("PAYMENT_NOT_PENDING");
        }

        const expectedAmountUsd = String(
            initialPayment.amount_usd || ""
        );

        /*
         * Capture trực tiếp tại PayPal.
         * Request ID cố định theo payment để hỗ trợ retry idempotent.
         */
        try {
            await paypalService.captureOrder(
                orderId,
                `capture-payment-${paymentId}`
            );
        } catch (captureError) {
            /*
             * Có thể PayPal đã Capture thành công nhưng
             * response bị mất. Đọc Order lại để xác minh.
             */
            console.warn(
                "PAYPAL CAPTURE REQUEST RESULT:",
                captureError.message
            );
        }

        const paypalOrder = await paypalService.getOrderDetails(
            orderId
        );

        const verified = paypalService.verifyCompletedCapture(
            paypalOrder,
            {
                expectedOrderId: orderId,
                expectedAmountUsd,
                expectedPaymentId: paymentId
            }
        );

        connection = await db.getConnection();
        await connection.beginTransaction();

        const [paymentRows] = await connection.execute(
            `SELECT *
             FROM payments
             WHERE id = ?
               AND user_id = ?
               AND method = 'paypal'
             LIMIT 1
             FOR UPDATE`,
            [paymentId, userId]
        );

        if (!paymentRows.length) {
            throw new Error("PAYMENT_NOT_FOUND");
        }

        const payment = paymentRows[0];

        if (
            String(payment.paypal_order_id || "") !== orderId ||
            String(payment.amount_usd || "") !== expectedAmountUsd
        ) {
            throw new Error("PAYPAL_PAYMENT_CHANGED");
        }

        if (payment.status === "paid") {
            if (
                String(payment.paypal_capture_id || "") ===
                verified.captureId
            ) {
                await connection.commit();

                return res.json({
                    success: true,
                    duplicate: true,
                    paymentId,
                    captureId: verified.captureId,
                    message: "Payment already completed"
                });
            }

            throw new Error("PAYPAL_CAPTURE_CONFLICT");
        }

        if (
            !["pending", "pending_review"].includes(payment.status) ||
            payment.paypal_capture_id
        ) {
            throw new Error("PAYMENT_NOT_PENDING");
        }

        const validated = validatePayment(payment);

        /*
         * Xác minh lại dữ liệu thanh toán đã lưu.
         */
        const snapshotAmountUsd = String(
            validated.snapshot.amountUsd || ""
        );

        if (
            snapshotAmountUsd !== expectedAmountUsd ||
            validated.snapshot.currency !== "USD" ||
            Number(validated.snapshot.amount) !== validated.amount
        ) {
            throw new Error("INVALID_PAYMENT_SNAPSHOT");
        }

        /*
        * Kích hoạt payment và lưu Capture ID trong cùng UPDATE.
        */
        const activation = await activateVerifiedPayment(
            connection,
            payment,
            validated,
            verified.captureId
        );

        await connection.commit();

        console.log("PAYPAL PAYMENT COMPLETED:", {
            paymentId,
            userId,
            orderId,
            captureId: verified.captureId,
            amountVnd: payment.amount,
            amountUsd: payment.amount_usd,
            plan: activation.plan,
            paymentType: activation.paymentType,
            expireAt: activation.expireAt
        });

        return res.json({
            success: true,
            paymentId,
            captureId: verified.captureId,
            plan: activation.plan,
            cycle: payment.cycle,
            expireAt: activation.expireAt,
            paymentType: activation.paymentType
        });

    } catch (err) {
        if (connection) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error(
                    "PAYPAL CAPTURE ROLLBACK ERROR:",
                    rollbackError
                );
            }
        }

        const messages = {
            PAYPAL_ORDER_MISMATCH: [400, "PayPal Order does not match payment"],
            PAYPAL_CAPTURE_NOT_COMPLETED: [409, "PayPal payment is not completed"],
            PAYPAL_AMOUNT_MISMATCH: [400, "PayPal amount mismatch"],
            PAYPAL_CURRENCY_MISMATCH: [400, "PayPal currency mismatch"],
            PAYPAL_MERCHANT_MISMATCH: [400, "PayPal merchant mismatch"],
            PAYPAL_PAYMENT_REFERENCE_MISMATCH: [400, "Payment reference mismatch"],
            PAYPAL_CAPTURE_INVALID: [400, "Invalid PayPal capture"],
            PAYPAL_CAPTURE_CONFLICT: [409, "PayPal capture already processed or conflicted"],
            PAYPAL_PAYMENT_CHANGED: [409, "Payment data changed"],
            PAYMENT_NOT_PENDING: [409, "Payment is not pending"],
            PAYMENT_NOT_FOUND: [404, "Payment not found"],
            INVALID_PAYMENT_DATA: [400, "Invalid payment data"],
            INVALID_PAYMENT_SNAPSHOT: [400, "Invalid payment snapshot"],
            INVALID_PAYMENT_TYPE: [400, "Invalid payment type"],
            INVALID_PAYMENT_AMOUNT: [400, "Payment amount mismatch"],
            INVALID_UPGRADE_QUOTE: [400, "Invalid upgrade quote"],
            PAYPAL_ZERO_AMOUNT_NOT_ALLOWED: [400, "Zero amount PayPal payment is not allowed"],
            USER_NOT_ON_PRO_PLAN: [400, "User is not currently on PRO"],
            PRO_SUBSCRIPTION_EXPIRED: [400, "PRO subscription has expired"],
            PLAN_CYCLE_MISMATCH: [400, "PRO cycle mismatch"],
            UPGRADE_CYCLE_MISMATCH: [400, "Upgrade cycle mismatch"],
            UPGRADE_QUOTE_EXPIRED: [409, "Upgrade quote has expired"],
            PLAN_DOWNGRADE_NOT_ALLOWED: [400, "Plan downgrade is not allowed"],
            UPGRADE_SOURCE_PLAN_INVALID: [400, "Upgrade source plan is invalid"],
            USER_NOT_FOUND: [404, "User not found"],
            REFERRAL_REWARD_RULE_NOT_FOUND: [500, "Referral reward rule not found"],
            INVALID_REFERRAL_REWARD_CONFIG: [500, "Invalid referral reward configuration"],
            REFERRAL_FIRST_PURCHASE_UPDATE_FAILED: [500, "Referral attribution update failed"]
        };

        const [status, message] = messages[err.message] || [
            500,
            "PayPal capture processing failed"
        ];

        console.error("PAYPAL CAPTURE ERROR:", err);

        return res.status(status).json({
            success: false,
            error: message,
            code: err.message || "PAYPAL_CAPTURE_FAILED"
        });

    } finally {
        if (connection) {
            connection.release();
        }
    }
});

module.exports = router;
