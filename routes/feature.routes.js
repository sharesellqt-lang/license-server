
/* =====================================================
   TOOLS HUB — FEATURE PERMISSION ROUTES

   Chức năng:
   - Kiểm tra quyền sử dụng Feature.
   - Kích hoạt Trial một lần duy nhất.
   - Chống kích hoạt Trial đồng thời.
   - Giữ nguyên Backend Feature Service.
   - Guest được kiểm tra Feature FREE.

   Trial Policy:
   - proMode: một lần / tài khoản.
   - vipMode: một lần / tài khoản.
   - Feature riêng: một lần / Feature / tài khoản.
   - Trial hết hạn không được kích hoạt lại.
   - PRO Trial và VIP Trial độc lập.

   Database:
   - UNIQUE (user_id, feature_key).

   API:
   - GET /feature-access?feature=FEATURE_KEY
   - POST /activate-feature-trial
===================================================== */

"use strict";

const express = require("express");
const router = express.Router();

const authMiddleware = require("../middleware/auth");
const optionalAuth = require("../middleware/optionalAuth");
const db = require("../db");

const permissions = require("../permissions/tool.permissions");

const {
    canAccessFeature
} = require("../services/feature.service");


/* =====================================================
   ACTIVATE FEATURE TRIAL

   - Bắt buộc đăng nhập.
   - Mỗi Feature chỉ được Trial một lần.
   - Kiểm tra toàn bộ lịch sử Trial.
   - UNIQUE INDEX chống kích hoạt đồng thời.
===================================================== */

router.post(
    "/activate-feature-trial",
    authMiddleware,
    async (req, res) => {

        try {

            // =====================================
            // 1. VALIDATE FEATURE
            // =====================================

            const feature = String(
                req.body?.feature || ""
            ).trim();

            if (!feature) {
                return res.status(400).json({
                    success: false,
                    error: "INVALID_FEATURE"
                });
            }

            const config = permissions.features?.[feature];

            if (!config) {
                return res.status(400).json({
                    success: false,
                    error: "INVALID_FEATURE"
                });
            }

            // =====================================
            // 2. VALIDATE TRIAL CONFIG
            // =====================================

            const trialDays = Number(config.trialDays);

            if (
                !Number.isSafeInteger(trialDays) ||
                trialDays <= 0
            ) {
                return res.status(400).json({
                    success: false,
                    error: "TRIAL_NOT_AVAILABLE"
                });
            }

            const requiredPlan = String(
                config.requiredPlan || ""
            ).trim().toLowerCase();

            if (!["pro", "vip"].includes(requiredPlan)) {
                return res.status(400).json({
                    success: false,
                    error: "INVALID_FEATURE"
                });
            }

            // =====================================
            // 3. VALIDATE USER
            // =====================================

            const userId = req.user?.id;

            if (!userId) {
                return res.status(401).json({
                    success: false,
                    error: "LOGIN_REQUIRED"
                });
            }

            // =====================================
            // 4. CHECK TRIAL HISTORY
            // =====================================

            const [trialRows] = await db.query(
                `
                SELECT id
                FROM user_feature_trials
                WHERE user_id = ?
                  AND feature_key = ?
                LIMIT 1
                `,
                [
                    userId,
                    feature
                ]
            );

            if (
                Array.isArray(trialRows) &&
                trialRows.length > 0
            ) {
                return res.status(409).json({
                    success: false,
                    error: "TRIAL_ALREADY_USED"
                });
            }

            // =====================================
            // 5. CALCULATE EXPIRATION
            // =====================================

            const expiresAt = new Date(
                Date.now() + trialDays * 86400000
            );

            // =====================================
            // 6. INSERT TRIAL
            // =====================================

            try {

                await db.query(
                    `
                    INSERT INTO user_feature_trials
                    (
                        user_id,
                        feature_key,
                        required_plan,
                        activated_at,
                        expires_at,
                        is_active
                    )
                    VALUES (?, ?, ?, NOW(), ?, 1)
                    `,
                    [
                        userId,
                        feature,
                        requiredPlan,
                        expiresAt
                    ]
                );

            } catch (err) {

                // UNIQUE INDEX bảo vệ trường hợp
                // nhiều request kích hoạt đồng thời.

                if (err.code === "ER_DUP_ENTRY") {
                    return res.status(409).json({
                        success: false,
                        error: "TRIAL_ALREADY_USED"
                    });
                }

                throw err;
            }

            // =====================================
            // 7. SUCCESS
            // =====================================

            return res.json({
                success: true,
                feature,
                expiresAt
            });

        } catch (err) {

            console.error("ACTIVATE TRIAL ERROR:", err);

            return res.status(500).json({
                success: false,
                error: "TRIAL_ACTIVATION_FAILED"
            });
        }
    }
);


/* =====================================================
   FEATURE ACCESS

   - Guest được kiểm tra Feature FREE.
   - Tài khoản được kiểm tra Plan và Trial.
   - Token sai hoặc hết hạn bị từ chối.
   - Backend là nguồn quyết định quyền.
===================================================== */

router.get(
    "/feature-access",
    optionalAuth,
    async (req, res) => {

        try {

            // =====================================
            // 1. VALIDATE FEATURE
            // =====================================

            const feature = String(
                req.query.feature || ""
            ).trim();

            if (!feature) {
                return res.status(400).json({
                    allowed: false,
                    error: "MISSING_FEATURE"
                });
            }

            const config = permissions.features?.[feature];

            if (!config) {
                return res.status(404).json({
                    allowed: false,
                    error: "FEATURE_NOT_FOUND"
                });
            }

            // =====================================
            // 2. CHECK BACKEND PERMISSION
            // =====================================

            const allowed = await canAccessFeature(
                req.user,
                feature
            );

            // =====================================
            // 3. BUILD RESPONSE
            // =====================================

            const requiredPlan = String(
                config.requiredPlan || ""
            ).trim().toLowerCase();

            let reason = "PLAN_REQUIRED";

            if (allowed === true) {
                reason = "ALLOWED";

            } else if (
                !req.user &&
                requiredPlan !== "free"
            ) {
                reason = "LOGIN_REQUIRED";
            }

            return res.json({
                allowed: allowed === true,
                requiredPlan,
                reason
            });

        } catch (err) {

            console.error("FEATURE ACCESS ERROR:", err);

            return res.status(500).json({
                allowed: false,
                error: "FEATURE_ACCESS_FAILED"
            });
        }
    }
);


module.exports = router;
