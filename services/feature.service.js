
"use strict";

/* =====================================================
   TOOLS HUB — FEATURE PERMISSION SERVICE

   Chức năng:
   - Là nguồn quyết định quyền sử dụng Feature tại Backend.
   - Đọc cấp độ yêu cầu từ tool.permissions.js.
   - Kiểm tra quyền theo FREE / PRO / VIP.
   - Kiểm tra Trial riêng của Feature.
   - Hỗ trợ Trial theo gói PRO / VIP.
   - Cho phép Admin vượt qua giới hạn Plan.
   - Từ chối Feature không tồn tại hoặc cấu hình sai.

   Public Function:
   - canAccessFeature(user, feature)

   QUY TẮC TRIAL:
   - Trial proMode:
     + Mở tất cả Feature PRO.
     + Mở tất cả Feature FREE.
     + Không mở Feature VIP.

   - Trial vipMode:
     + Mở tất cả Feature VIP.
     + Mở tất cả Feature PRO.
     + Mở tất cả Feature FREE.

   - Trial riêng:
     + Chỉ mở Feature có feature_key tương ứng.

   NGUYÊN TẮC:
   - Backend là nguồn quyết định quyền chính thức.
   - Plan lấy từ tài khoản đã xác minh.
   - Trial phải gắn với user_id.
   - Trial phải còn hiệu lực và is_active = 1.
   - Không cấp quyền cho Guest đối với PRO / VIP.
   - Feature không có cấu hình mặc định bị từ chối.
===================================================== */

const permissions = require("../permissions/tool.permissions");
const db = require("../db");

const PLAN_RANK = Object.freeze({
    free: 0,
    pro: 1,
    vip: 2
});

/*
 * canAccessFeature(user, feature)
 *
 * Thứ tự kiểm tra:
 * 1. Feature key hợp lệ.
 * 2. Feature có cấu hình Backend.
 * 3. Plan yêu cầu hợp lệ.
 * 4. Guest.
 * 5. Admin.
 * 6. Trial riêng và Trial theo gói.
 * 7. Plan trả phí.
 *
 * Fail-closed:
 * - Feature sai cấu hình: false.
 * - Plan không hợp lệ: false.
 * - Trial không tồn tại/hết hạn: không được hưởng Trial.
 * - Lỗi DB: throw để API xử lý lỗi, không tự cấp quyền.
 */
async function canAccessFeature(user, feature) {

    const featureKey = String(feature || "").trim();

    if (!featureKey) {
        return false;
    }

    // Chỉ chấp nhận Feature được khai báo trong Backend.
    const config = permissions.features?.[featureKey];

    if (!config) {
        return false;
    }

    const requiredPlan = String(
        config.requiredPlan || ""
    ).trim().toLowerCase();

    const requiredRank = PLAN_RANK[requiredPlan];

    if (requiredRank === undefined) {
        return false;
    }

    // Guest chỉ được sử dụng Feature FREE.
    if (!user || !user.id) {
        return requiredRank === PLAN_RANK.free;
    }

    // Admin được sử dụng mọi Feature.
    if (user.isAdmin === true) {
        return true;
    }

    /*
     * Xác định các Trial key có thể cấp quyền.
     *
     * Mọi Feature đều có thể được mở bằng Trial riêng.
     *
     * Feature PRO:
     * - Trial riêng.
     * - PRO Trial.
     * - VIP Trial.
     *
     * Feature VIP:
     * - Trial riêng.
     * - VIP Trial.
     *
     * Feature FREE không cần Trial vì mọi tài khoản
     * và Guest đều đã có quyền sử dụng.
     */
    const trialKeys = new Set();

    if (requiredRank > PLAN_RANK.free) {

        // Trial riêng của Feature.
        trialKeys.add(featureKey);

        if (requiredRank <= PLAN_RANK.pro) {

            // PRO Trial mở Feature PRO.
            trialKeys.add("proMode");

            // VIP Trial kế thừa quyền PRO.
            trialKeys.add("vipMode");

        } else if (requiredRank <= PLAN_RANK.vip) {

            // VIP Trial mở Feature VIP.
            trialKeys.add("vipMode");
        }
    }

    /*
     * Kiểm tra Trial còn hiệu lực.
     * Các key được truyền bằng parameter, không nối
     * dữ liệu người dùng trực tiếp vào SQL.
     */
    if (trialKeys.size > 0) {

        const keys = [...trialKeys];

        const placeholders = keys
            .map(() => "?")
            .join(", ");

        const [trialRows] = await db.query(
            `
            SELECT id
            FROM user_feature_trials
            WHERE user_id = ?
              AND feature_key IN (${placeholders})
              AND is_active = 1
              AND expires_at > NOW()
            LIMIT 1
            `,
            [
                user.id,
                ...keys
            ]
        );

        if (
            Array.isArray(trialRows) &&
            trialRows.length > 0
        ) {
            return true;
        }
    }

    // Plan được lấy từ tài khoản đã xác minh ở Backend.
    const userPlan = String(
        user.plan || "free"
    ).trim().toLowerCase();

    const userRank = PLAN_RANK[userPlan];

    if (userRank === undefined) {
        return false;
    }

    // Quyền theo Plan trả phí.
    return userRank >= requiredRank;
}

module.exports = {
    canAccessFeature
};
