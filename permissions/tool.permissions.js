
/* =====================================================
   TOOLS HUB — FEATURE PERMISSION CONFIGURATION

   Chức năng:
   - Khai báo danh sách tính năng cần kiểm tra quyền.
   - Xác định Plan yêu cầu: FREE / PRO / VIP.
   - Khai báo thời hạn dùng thử Trial cho từng tính năng.
   - Là nguồn cấu hình chung cho Backend Feature Service.

   Cấu trúc:
   - features: Danh sách tính năng.
   - requiredPlan: Gói yêu cầu (free / pro / vip).
   - trialDays: Số ngày dùng thử được phép.

   Cách sử dụng trong Backend:
   - Import bằng require("../permissions/tool.permissions").
   - Truy cập permissions.features[feature].
   - Service dùng requiredPlan để kiểm tra quyền.
   - Service dùng trialDays để xử lý điều kiện kích hoạt Trial.

   Vai trò trong hệ thống quyền:
   - Là nguồn cấu hình Plan yêu cầu cho từng tính năng.
   - Không trực tiếp xác thực JWT hoặc người dùng.
   - Không trực tiếp cấp quyền cho Guest.
   - Không thay thế việc kiểm tra quyền tại Backend.
   - Trial chỉ áp dụng cho tài khoản đủ điều kiện.

   Lưu ý:
   - Mỗi feature key chỉ được khai báo một lần.
   - requiredPlan phải là free / pro / vip.
   - trialDays = 0 nghĩa là không có Trial.
   - Không dùng dữ liệu cấu hình từ Client để thay thế
     cấu hình quyền tại file này.
===================================================== */

module.exports = {

  features: {

    // =====================
    // GENERAL PRO / VIP
    // =====================

    proMode: {
      requiredPlan: "pro",
      trialDays: 2
    },

    vipMode: {
      requiredPlan: "vip",
      trialDays: 1
    },

    exportCSV: {
      requiredPlan: "vip",
      trialDays: 0
    },

    // =====================
    // AIRDROP HUNTER PRO
    // =====================

    galxeScanner: {
      requiredPlan: "pro",
      trialDays: 2
    },

    zealyScanner: {
      requiredPlan: "pro",
      trialDays: 2
    },

    layer3Scanner: {
      requiredPlan: "pro",
      trialDays: 2
    },

    questnScanner: {
      requiredPlan: "pro",
      trialDays: 2
    },

    csvExport: {
      requiredPlan: "pro",
      trialDays: 2
    },

    telegramAlert: {
      requiredPlan: "pro",
      trialDays: 2
    },

    // =====================
    // AIRDROP HUNTER VIP
    // =====================

    aiScore: {
      requiredPlan: "vip",
      trialDays: 1
    },

    smartRanking: {
      requiredPlan: "vip",
      trialDays: 1
    },

    walletTracking: {
      requiredPlan: "vip",
      trialDays: 1
    },

    // =====================
    // STOCK METRICS PRO
    // =====================

    saveHistory: {
      requiredPlan: "pro",
      trialDays: 2
    },

    batchCalculation: {
      requiredPlan: "pro",
      trialDays: 2
    },

    stockAnalysis: {
      requiredPlan: "pro",
      trialDays: 2
    },

    // csvExport đã khai báo ở Airdrop Hunter PRO.
    // Không khai báo lần thứ hai.

    // =====================
    // STOCK METRICS VIP
    // =====================

    aiInsight: {
      requiredPlan: "vip",
      trialDays: 1
    },

    smartEvaluation: {
      requiredPlan: "vip",
      trialDays: 1
    },

    compareMetrics: {
      requiredPlan: "vip",
      trialDays: 1
    },

    watchlistTemplates: {
      requiredPlan: "vip",
      trialDays: 1
    },

    // =====================
    // PASSWORD GENERATOR PRO
    // =====================

    password_unique: {
      requiredPlan: "pro",
      trialDays: 2
    },

    password_long_length: {
      requiredPlan: "pro",
      trialDays: 2
    },

    // =====================
    // PASSWORD GENERATOR VIP
    // =====================

    password_custom_length: {
      requiredPlan: "vip",
      trialDays: 1
    }

  }

};
