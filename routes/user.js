
/* =====================================================
   TOOLS HUB — USER PROFILE & PLAN STATUS API

   Chức năng:
   - Xác thực tài khoản thông qua auth middleware.
   - Lấy thông tin tài khoản từ Database.
   - Lấy các Feature Trial đang hoạt động.
   - Xác định Plan và thời hạn sử dụng hiện tại.
   - Trả trạng thái tài khoản cho Frontend.

   API:
   - GET /me

   Middleware:
   - middleware/auth.js

   Database:
   - users
   - user_feature_trials

   Vai trò trong hệ thống quyền:
   - Là nguồn dữ liệu tài khoản và Plan đã xác thực.
   - Cung cấp trạng thái đăng nhập, Admin, Trial và thời hạn.
   - Frontend sử dụng dữ liệu này để hiển thị trạng thái.
   - Không được tin tưởng Plan do Client tự gửi lên.
   - Không thay thế việc kiểm tra quyền tại từng API nghiệp vụ.

   Lưu ý:
   - API chỉ dành cho tài khoản đã đăng nhập.
   - Guest không cần gọi /me để sử dụng tính năng công khai.
===================================================== */

const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const db = require("../db");
const { getPlan } = require("../routes/plans");
const permissions = require("../permissions/tool.permissions");

router.get("/me", auth, async (req, res) => {
  try {
    // Lấy thông tin user
    const [[user]] = await db.query(
      "SELECT id, plan, created_at, expire_at FROM users WHERE id = ?",
      [req.user.id]
    );

    const [trials] = await db.query(
  `
  SELECT *
  FROM user_feature_trials
  WHERE user_id = ?
    AND is_active = 1
    AND expires_at > NOW()
  `,
  [user.id]
);

    if (!user) return res.status(404).json({ error: "User not found" });

    const trialFeatures = trials.map(t => t.feature_key);

    const hasProTrial = trialFeatures.includes("proMode");
    const hasVipTrial = trialFeatures.includes("vipMode");

    let trialExpireAt = null;

if (hasVipTrial) {

  const vipTrial =
    trials.find(
      t => t.feature_key === "vipMode"
    );

  trialExpireAt =
    vipTrial?.expires_at || null;

}
else if (hasProTrial) {

  const proTrial =
    trials.find(
      t => t.feature_key === "proMode"
    );

  trialExpireAt =
    proTrial?.expires_at || null;

}

    const planKey =
      hasVipTrial
        ? "vip"
        : hasProTrial
          ? "pro"
          : (user.plan || "free");
    const planData = getPlan(planKey);

    // Tính planStartDate
    let planStartDate;
    if (user.expire_at && planData) {
      planStartDate = new Date(user.expire_at);
      planStartDate.setDate(planStartDate.getDate() - (planData.durationDays || 0));
    } else {
      planStartDate = new Date(user.created_at);
    }
const now = Date.now();

const effectiveExpireAt =
  trialExpireAt ||
  user.expire_at;

const expireAt =
  effectiveExpireAt
    ? new Date(
        effectiveExpireAt
      )
    : null;

// ==============================
// CALCULATE DAYS LEFT
// ==============================

let daysLeft = 0;

if (expireAt && expireAt.getTime() > now) {

  daysLeft = Math.ceil(
    (expireAt.getTime() - now) / 86400000
  );

  // Giới hạn số ngày hiển thị theo Trial configuration
  if (hasVipTrial) {

    const maxTrialDays =
      Number(permissions.features?.vipMode?.trialDays || 0);

    if (maxTrialDays > 0) {
      daysLeft = Math.min(daysLeft, maxTrialDays);
    }

  } else if (hasProTrial) {

    const maxTrialDays =
      Number(permissions.features?.proMode?.trialDays || 0);

    if (maxTrialDays > 0) {
      daysLeft = Math.min(daysLeft, maxTrialDays);
    }

  }
}

const isLicensed =
  expireAt &&
  expireAt.getTime() > now;

const activePlan =
  isLicensed
    ? (user.plan || "free")
    : "free";

console.log("REQ.USER =", req.user);
const isAdmin = !!req.user.isAdmin;

return res.json({
  id: user.id,
  plan: planKey,
  licensed: !!isLicensed,
  trialFeatures,
  daysLeft,

  isAdmin, // ✅ dùng biến đã normalize

  planStartDate:
    planKey === "free"
      ? null
      : planStartDate,

  expireAt: effectiveExpireAt
});

  } catch (err) {
    console.error("Error in /me:", err);
    return res.status(500).json({ error: "Failed to fetch user info" });
  }
});

module.exports = router;