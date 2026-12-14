
const express = require("express");
const router = express.Router();

const authMiddleware = require("../middleware/auth");
const db = require("../db");
const permissions = require("../permissions/tool.permissions");

const {
    canAccessFeature
} = require("../services/feature.service");

/* =====================================
   ACTIVATE FEATURE TRIAL
===================================== */

router.post(
    "/activate-feature-trial",
    authMiddleware,
    async (req, res) => {
        try {
            const feature = req.body?.feature;
            const config = permissions.features?.[feature];

            if (!config) {
                return res.status(400).json({
                    error: "Invalid feature"
                });
            }

            const trialDays = Number(config.trialDays || 0);

            if (!Number.isFinite(trialDays) || trialDays <= 0) {
                return res.status(400).json({
                    error: "Trial is not available for this feature"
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
                    error: "Trial already active"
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
                error: "Unable to activate trial"
            });
        }
    }
);

/* =====================================
   FEATURE ACCESS
===================================== */

router.get(
    "/feature-access",
    authMiddleware,
    async (req, res) => {
        try {
            const feature = req.query.feature;

            if (!feature) {
                return res.status(400).json({
                    allowed: false,
                    error: "Missing feature"
                });
            }

            // req.user được authMiddleware lấy từ DB.
            const allowed = await canAccessFeature(
                req.user,
                feature
            );

            return res.json({
                allowed: allowed === true
            });

        } catch (err) {
            console.error("FEATURE ACCESS ERROR:", err);

            return res.status(500).json({
                allowed: false,
                error: "Unable to verify feature access"
            });
        }
    }
);

module.exports = router;
