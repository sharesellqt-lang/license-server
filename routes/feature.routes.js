
/* =====================================================
   TOOLS HUB — FEATURE PERMISSION ROUTES

   Chức năng:
   - Cung cấp API kiểm tra quyền sử dụng Feature.
   - Cung cấp API kích hoạt dùng thử Trial.
   - Kết nối Feature Service với Frontend.
   - Xác minh tài khoản trước các thao tác Trial và kiểm tra
     quyền theo tài khoản.

   API:
   - GET /feature-access?feature=FEATURE_KEY
   - POST /activate-feature-trial
     Body: { feature: "FEATURE_KEY" }

   Middleware:
   - authMiddleware: bắt buộc đăng nhập và xác minh tài khoản.
   - feature.service.js: kiểm tra quyền Feature.
   - tool.permissions.js: cấu hình Plan và Trial.

   Vai trò trong hệ thống quyền:
   - Feature Access API kiểm tra quyền tài khoản.
   - Trial API chỉ cho phép tài khoản đã xác minh kích hoạt.
   - Không trực tiếp cấp quyền Admin.
   - Không cấp quyền công khai cho Guest qua API tài khoản.
   - Các API sử dụng tính năng công khai cần được thiết kế
     riêng để Guest không phải đăng nhập.

   Lưu ý:
   - Frontend không được tự quyết định kết quả quyền.
   - Trial phải được kiểm tra và ghi nhận tại Backend.
   - Các API riêng tư phải tiếp tục yêu cầu xác thực.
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

/*
 * ACTIVATE FEATURE TRIAL
 * Bắt buộc đăng nhập.
 */
router.post(
    "/activate-feature-trial",
    authMiddleware,
    async (req, res) => {
        try {
            const feature = String(
                req.body?.feature || ""
            ).trim();

            const config = permissions.features?.[feature];

            if (!config) {
                return res.status(400).json({
                    success: false,
                    error: "INVALID_FEATURE"
                });
            }

            const trialDays = Number(config.trialDays || 0);

            if (!Number.isFinite(trialDays) || trialDays <= 0) {
                return res.status(400).json({
                    success: false,
                    error: "TRIAL_NOT_AVAILABLE"
                });
            }

            const userId = req.user.id;

            const [active] = await db.query(
                `
                SELECT id
                FROM user_feature_trials
                WHERE user_id = ?
                  AND feature_key = ?
                  AND is_active = 1
                  AND expires_at > NOW()
                LIMIT 1
                `,
                [userId, feature]
            );

            if (active.length > 0) {
                return res.status(409).json({
                    success: false,
                    error: "TRIAL_ALREADY_ACTIVE"
                });
            }

            const expiresAt = new Date(
                Date.now() + trialDays * 86400000
            );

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
                    config.requiredPlan,
                    expiresAt
                ]
            );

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

/*
 * FEATURE ACCESS
 * Guest được phép kiểm tra Feature FREE.
 * Tài khoản đăng nhập được kiểm tra Plan và Trial.
 * Token sai vẫn bị từ chối.
 */
router.get(
    "/feature-access",
    optionalAuth,
    async (req, res) => {
        try {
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

            const allowed = await canAccessFeature(
                req.user,
                feature
            );

            const requiredPlan = String(
                config.requiredPlan || ""
            ).toLowerCase();

            let reason = "PLAN_REQUIRED";

            if (allowed) {
                reason = "ALLOWED";
            } else if (!req.user && requiredPlan !== "free") {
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
