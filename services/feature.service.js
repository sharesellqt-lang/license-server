
"use strict";

const permissions = require("../permissions/tool.permissions");
const { PLANS } = require("../routes/plans");
const db = require("../db");

async function canAccessFeature(user, feature) {
    if (!user || !user.id || !feature) return false;

    const config = permissions.features?.[feature];
    if (!config) return false;

    // ADMIN được phép sử dụng feature.
    // Quyền quản trị các API admin vẫn phải kiểm tra riêng.
    if (user.isAdmin === true) return true;

    const requiredPlan = String(
        config.requiredPlan || ""
    ).toLowerCase().trim();

    const requiredLevel = PLANS[requiredPlan]?.level;

    if (typeof requiredLevel !== "number") {
        return false;
    }

    // 1. Kiểm tra trial đang hoạt động.
    const [trialRows] = await db.query(
        `
        SELECT id
        FROM user_feature_trials
        WHERE user_id = ?
          AND feature_key = ?
          AND is_active = 1
          AND expires_at > NOW()
        LIMIT 1
        `,
        [user.id, feature]
    );

    if (trialRows.length > 0) {
        return true;
    }

    // 2. Kiểm tra gói hiện tại lấy từ DB/auth middleware.
    const userPlan = String(
        user.plan || "free"
    ).toLowerCase().trim();

    const userLevel = PLANS[userPlan]?.level;

    if (typeof userLevel !== "number") {
        return false;
    }

    return userLevel >= requiredLevel;
}

module.exports = {
    canAccessFeature
};
