
/* =====================================================
   TOOLS HUB — FEATURE PERMISSION SERVICE

   Chức năng:
   - Là nguồn quyết định quyền sử dụng Feature tại Backend.
   - Đọc cấp độ yêu cầu từ tool.permissions.js.
   - Kiểm tra quyền theo FREE / PRO / VIP.
   - Kiểm tra Trial theo tài khoản và Feature.
   - Cho phép Admin vượt qua giới hạn Plan.
   - Từ chối Feature không tồn tại hoặc cấu hình sai.

   Public Function:
   - canAccessFeature(user, feature)

   Quy tắc:
   - FREE: Guest và tài khoản đăng nhập đều được sử dụng.
   - PRO: yêu cầu tài khoản đăng nhập có PRO trở lên
     hoặc Trial hợp lệ.
   - VIP: yêu cầu tài khoản đăng nhập có VIP
     hoặc Trial hợp lệ.
   - Admin: được phép sử dụng mọi Feature.

   Vai trò:
   - Chỉ quyết định quyền Feature.
   - Không xác thực JWT.
   - Không xử lý giao diện.
   - Không tự cấp quyền cho Guest đối với PRO / VIP.
   - Không thay thế kiểm tra quyền Admin của API quản trị.

   Nguyên tắc:
   - Tài khoản phải được Backend xác minh.
   - Plan lấy từ dữ liệu đáng tin cậy của Backend.
   - Trial phải gắn với user_id và feature_key.
   - Feature không có cấu hình mặc định bị từ chối.
===================================================== */

"use strict";

const permissions = require("../permissions/tool.permissions");
const db = require("../db");

const PLAN_RANK = Object.freeze({
    free: 0,
    pro: 1,
    vip: 2
});

async function canAccessFeature(user, feature) {
    const featureKey = String(feature || "").trim();

    if (!featureKey) return false;

    const config = permissions.features?.[featureKey];

    if (!config) return false;

    const requiredPlan = String(
        config.requiredPlan || ""
    ).trim().toLowerCase();

    const requiredRank = PLAN_RANK[requiredPlan];

    if (requiredRank === undefined) return false;

    // Guest chỉ được sử dụng Feature FREE.
    if (!user || !user.id) {
        return requiredPlan === "free";
    }

    // Admin được sử dụng mọi Feature.
    if (user.isAdmin === true) return true;

    // Kiểm tra Trial theo tài khoản và Feature.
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
        [user.id, featureKey]
    );

    if (trialRows.length > 0) return true;

    // Plan được lấy từ tài khoản đã xác minh ở Backend.
    const userPlan = String(
        user.plan || "free"
    ).trim().toLowerCase();

    const userRank = PLAN_RANK[userPlan];

    if (userRank === undefined) return false;

    return userRank >= requiredRank;
}

module.exports = {
    canAccessFeature
};
