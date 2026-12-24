
/*
 * TOOLS HUB — PAYMENT WEBHOOK ROUTES
 *
 * Chức năng:
 * - Tiếp nhận thông báo thanh toán từ cổng thanh toán.
 * - Xác định đơn hàng bằng nội dung chuyển khoản.
 * - Đối chiếu giao dịch với đơn hàng trong Database.
 * - Chống xử lý trùng giao dịch.
 * - Xác nhận thanh toán và cập nhật trạng thái đơn hàng.
 * - Kích hoạt Plan PRO / VIP sau khi thanh toán hợp lệ.
 * - Xử lý mua mới, gia hạn và nâng cấp PRO lên VIP.
 *
 * API:
 * - POST /api/payment-webhook
 *
 * Dependencies:
 * - db
 * - services/planService.js
 * - routes/plans.js
 *
 * Vai trò trong hệ thống quyền:
 * - Là luồng xác nhận thanh toán và cấp Plan.
 * - Không trực tiếp xác thực phiên đăng nhập.
 * - Không xử lý Trial Feature.
 * - Không quyết định quyền Guest.
 * - Chỉ cấp Plan sau khi xác minh giao dịch hợp lệ.
 *
 * Nguyên tắc:
 * - Khóa đơn hàng trong transaction.
 * - Kiểm tra nội dung, số tiền, trạng thái và giao dịch.
 * - Cập nhật thanh toán và Plan trong cùng transaction.
 * - Không cho phép một giao dịch được sử dụng cho nhiều đơn hàng.
 * - Dùng chung công thức PRO Credit với các phương thức thanh toán khác.
 */

"use strict";

const express = require("express");
const router = express.Router();

const db = require("../db");
const planService = require("../services/planService");
const { getPlanPrice } = require("./plans");

// =====================================================
// HELPERS
// =====================================================

function normalizeContent(str) {
  return String(str || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/[^A-Z0-9]/g, "");
}

function parsePaymentReference(content) {
  const value = String(content || "").trim();

  // Định dạng nội dung do payment.js tạo:
  // USER_userId_paymentId
  const match = value.match(/^USER[_\s-]*(\d+)[_\s-]+(\d+)$/i);

  if (!match) {
    throw new Error("INVALID_PAYMENT_REFERENCE");
  }

  return {
    userId: Number(match[1]),
    paymentId: Number(match[2])
  };
}

function parseSnapshot(value) {
  if (!value) return {};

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

function isValidTimestamp(value) {
  return (
    Number.isSafeInteger(Number(value)) &&
    Number(value) > 0
  );
}

function isValidVndAmount(value) {
  return (
    Number.isSafeInteger(Number(value)) &&
    Number(value) >= 0
  );
}

// =====================================================
// PAYMENT WEBHOOK
// =====================================================

router.post("/payment-webhook", async (req, res) => {
  let connection;

  try {
    const { content, transactionId, amount } = req.body || {};

    if (!content || !transactionId || amount === undefined) {
      return res.status(400).json({
        success: false,
        error: "Missing data"
      });
    }

    const incomingContent = normalizeContent(content);
    const incomingTransactionId = String(transactionId).trim();
    const incomingAmount = Number(amount);

    if (
      !incomingContent ||
      !incomingTransactionId ||
      !Number.isSafeInteger(incomingAmount) ||
      incomingAmount <= 0
    ) {
      return res.status(400).json({
        success: false,
        error: "Invalid payment data"
      });
    }

    const reference = parsePaymentReference(content);

    if (
      !Number.isSafeInteger(reference.userId) ||
      reference.userId <= 0 ||
      !Number.isSafeInteger(reference.paymentId) ||
      reference.paymentId <= 0
    ) {
      throw new Error("INVALID_PAYMENT_REFERENCE");
    }

    connection = await db.getConnection();
    await connection.beginTransaction();

    // =================================================
    // 1. FIND AND LOCK EXACT PAYMENT
    // =================================================

    const [paymentRows] = await connection.execute(
      `SELECT *
       FROM payments
       WHERE id = ?
         AND user_id = ?
       LIMIT 1
       FOR UPDATE`,
      [reference.paymentId, reference.userId]
    );

    if (!paymentRows.length) {
      throw new Error("PAYMENT_NOT_FOUND");
    }

    const payment = paymentRows[0];

    // Chỉ nhận webhook cho giao dịch chuyển khoản Bank.
    if (String(payment.method || "").toLowerCase() !== "bank") {
      throw new Error("WEBHOOK_BANK_ONLY");
    }

    // Đối chiếu nội dung chuyển khoản với đơn trong database.
    if (normalizeContent(payment.content) !== incomingContent) {
      throw new Error("PAYMENT_CONTENT_MISMATCH");
    }

    // =================================================
    // 2. CHECK DUPLICATE TRANSACTION
    // =================================================

    const [duplicates] = await connection.execute(
      `SELECT id, user_id
       FROM payments
       WHERE transaction_id = ?
       LIMIT 1
       FOR UPDATE`,
      [incomingTransactionId]
    );

    if (duplicates.length) {
      const duplicate = duplicates[0];

      // Webhook gửi lại cùng giao dịch đã xử lý.
      if (Number(duplicate.id) === Number(payment.id)) {
        await connection.commit();

        return res.json({
          success: true,
          message: "Duplicate transaction",
          paymentId: payment.id
        });
      }

      throw new Error("TRANSACTION_ALREADY_USED");
    }

    // =================================================
    // 3. CHECK PAYMENT STATUS AND AMOUNT
    // =================================================

    if (!["pending", "pending_review"].includes(payment.status)) {
      throw new Error("PAYMENT_NOT_PENDING");
    }

    // Không cho phép webhook xử lý đơn hàng 0 đồng.
    // Đơn 0 đồng phải được xử lý theo luồng riêng.
    if (
      !isValidVndAmount(payment.amount) ||
      Number(payment.amount) <= 0
    ) {
      throw new Error("ZERO_AMOUNT_WEBHOOK_NOT_ALLOWED");
    }

    if (incomingAmount < Number(payment.amount)) {
      throw new Error("INSUFFICIENT_PAYMENT");
    }

    const plan = String(payment.plan || "").trim().toLowerCase();
    const cycle = String(payment.cycle || "month").trim().toLowerCase();

    if (!["pro", "vip"].includes(plan)) {
      throw new Error("INVALID_PAYMENT_PLAN");
    }

    if (!["month", "year"].includes(cycle)) {
      throw new Error("INVALID_PAYMENT_CYCLE");
    }

    // =================================================
    // 4. VALIDATE PAYMENT SNAPSHOT
    // =================================================

    const paymentSnapshot = parseSnapshot(payment.plan_snapshot);
    const paymentType = paymentSnapshot.type || "purchase";

    if (
      paymentSnapshot.cycle &&
      String(paymentSnapshot.cycle).toLowerCase() !== cycle
    ) {
      throw new Error("PAYMENT_CYCLE_MISMATCH");
    }

    if (
      paymentSnapshot.amount !== undefined &&
      Number(paymentSnapshot.amount) !== Number(payment.amount)
    ) {
      throw new Error("PAYMENT_AMOUNT_MISMATCH");
    }

    // =================================================
    // 5. APPLY PLAN
    // =================================================

    let planResult;

    if (paymentType === "upgrade") {
      // -------------------------------------------------
      // 5.1. VALIDATE UPGRADE TYPE
      // -------------------------------------------------

      if (
        paymentSnapshot.fromPlan !== "pro" ||
        paymentSnapshot.toPlan !== "vip" ||
        plan !== "vip"
      ) {
        throw new Error("INVALID_UPGRADE_PAYMENT");
      }

      // -------------------------------------------------
      // 5.2. VALIDATE SHARED PRO CREDIT QUOTE
      // -------------------------------------------------

      const vipPrice = Number(paymentSnapshot.vipPrice);
      const totalProCredit = Number(paymentSnapshot.totalProCredit);
      const appliedProCredit = Number(paymentSnapshot.appliedProCredit);

      const expectedVipPrice = Number(getPlanPrice("vip", cycle));

      if (
        !isValidTimestamp(paymentSnapshot.originalExpireMs) ||
        !Number.isSafeInteger(expectedVipPrice) ||
        expectedVipPrice <= 0 ||
        !Number.isSafeInteger(vipPrice) ||
        !Number.isSafeInteger(totalProCredit) ||
        !Number.isSafeInteger(appliedProCredit) ||
        vipPrice !== expectedVipPrice ||
        totalProCredit < 0 ||
        appliedProCredit < 0 ||
        appliedProCredit > vipPrice ||
        appliedProCredit !== Math.min(totalProCredit, vipPrice) ||
        Number(payment.amount) !== vipPrice - appliedProCredit
      ) {
        throw new Error("INVALID_UPGRADE_QUOTE");
      }

      // -------------------------------------------------
      // 5.3. APPLY PRO → VIP UPGRADE
      // -------------------------------------------------

      planResult = await planService.upgradePlan(connection, {
        userId: payment.user_id,
        cycle,
        expectedExpireMs: Number(paymentSnapshot.originalExpireMs)
      });

    } else if (
      paymentType === "purchase" ||
      paymentType === "renewal"
    ) {
      // -------------------------------------------------
      // 5.4. APPLY NEW PURCHASE OR RENEWAL
      // -------------------------------------------------

      planResult = await planService.applyPlan(connection, {
        userId: payment.user_id,
        plan,
        durationMonths: cycle === "year" ? 12 : 1,
        durationDays: 0,
        cycle,
        allowDowngrade: false
      });

    } else {
      throw new Error("INVALID_PAYMENT_TYPE");
    }

    // =================================================
    // 6. SAVE PAYMENT SNAPSHOT
    // =================================================

    const planSnapshot = JSON.stringify({
      ...paymentSnapshot,
      type: paymentType,
      plan,
      cycle,
      paymentId: payment.id,
      transactionId: incomingTransactionId,
      requestedAmount: Number(payment.amount),
      receivedAmount: incomingAmount,
      planBefore: planResult.planBefore,
      planAfter: planResult.planAfter,
      previousExpireAt: planResult.previousExpireAt || null,
      planStartDate: planResult.planStartDate || null,
      expireAt: planResult.expireAt,
      processedBy: "webhook"
    });

    // =================================================
    // 7. UPDATE PAYMENT
    // =================================================

    const [updateResult] = await connection.execute(
      `UPDATE payments
       SET status = 'paid',
           approved_by_admin = 1,
           transaction_id = ?,
           paid_at = NOW(),
           plan_start_date = ?,
           expire_at = ?,
           plan_snapshot = ?
       WHERE id = ?
         AND user_id = ?
         AND status IN ('pending', 'pending_review')`,
      [
        incomingTransactionId,
        planResult.planStartDate || null,
        planResult.expireAt,
        planSnapshot,
        payment.id,
        payment.user_id
      ]
    );

    if (!updateResult.affectedRows) {
      throw new Error("PAYMENT_UPDATE_FAILED");
    }

    // =================================================
    // 8. COMMIT
    // =================================================

    await connection.commit();

    console.log("PAYMENT SUCCESS:", {
      paymentId: payment.id,
      userId: payment.user_id,
      paymentType,
      plan,
      cycle,
      amount: incomingAmount
    });

    return res.json({
      success: true,
      message: "Payment processed",
      paymentId: payment.id,
      paymentType,
      plan: planResult.planAfter,
      expireAt: planResult.expireAt
    });

  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error("PAYMENT ROLLBACK ERROR:", rollbackError.message);
      }
    }

    const clientErrors = [
      "INVALID_PAYMENT_REFERENCE",
      "PAYMENT_NOT_FOUND",
      "PAYMENT_CONTENT_MISMATCH",
      "TRANSACTION_ALREADY_USED",
      "PAYMENT_NOT_PENDING",
      "INSUFFICIENT_PAYMENT",
      "INVALID_PAYMENT_PLAN",
      "INVALID_PAYMENT_CYCLE",
      "PAYMENT_CYCLE_MISMATCH",
      "PAYMENT_AMOUNT_MISMATCH",
      "INVALID_PAYMENT_SNAPSHOT",
      "INVALID_PAYMENT_TYPE",
      "INVALID_UPGRADE_PAYMENT",
      "INVALID_UPGRADE_QUOTE",
      "PLAN_DOWNGRADE_NOT_ALLOWED",
      "UPGRADE_SOURCE_PLAN_INVALID",
      "PLAN_EXPIRED",
      "UPGRADE_CYCLE_MISMATCH",
      "UPGRADE_QUOTE_EXPIRED",
      "PRO_SUBSCRIPTION_EXPIRED",
      "USER_NOT_FOUND",
      "WEBHOOK_BANK_ONLY",
      "ZERO_AMOUNT_WEBHOOK_NOT_ALLOWED"
    ];

    const status =
      err.message === "PAYMENT_NOT_FOUND" ? 404 :
      err.message === "TRANSACTION_ALREADY_USED" ? 409 :
      clientErrors.includes(err.message) ? 400 : 500;

    console.error("PAYMENT WEBHOOK ERROR:", {
      code: err.message,
      message: err.message
    });

    return res.status(status).json({
      success: false,
      error: "Webhook failed",
      code: err.message || "UNKNOWN_ERROR"
    });

  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
