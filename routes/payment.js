
"use strict";

const express = require("express");
const router = express.Router();

if (!process.env.BANK_ID || !process.env.BANK_ACCOUNT) {
  throw new Error("Missing BANK_ID or BANK_ACCOUNT in .env");
}

const auth = require("../middleware/auth");
const db = require("../db");
const planService = require("../services/planService");
const { getPlan, getPlanPrice } = require("./plans");
const {
  getPlanUpgradeQuote
} = require("../services/planUpgradeQuote.service");

/* Tạo nội dung chuyển khoản gắn với người dùng và payment ID. */
function buildPaymentNote(userId, paymentId) {
  return `USER_${userId}_${paymentId}`;
}

/* Lấy thông tin tài khoản ngân hàng từ môi trường. */
function getBankInfo() {
  return {
    name: process.env.BANK_NAME?.trim() || "",
    account: process.env.BANK_ACCOUNT.trim(),
    owner: process.env.BANK_OWNER?.trim() || ""
  };
}

/* Đọc plan_snapshot an toàn. */
function parseSnapshot(value) {
  if (!value) return {};

  if (typeof value === "object") return value;

  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

/* Tạo giao dịch Bank chờ xác nhận. */
async function createPaymentRecord(connection, {
  userId,
  plan,
  cycle,
  amount,
  snapshot
}) {
  const [result] = await connection.execute(
    `INSERT INTO payments
      (user_id, plan, amount, method, status, approved_by_admin,
       cycle, content, plan_snapshot)
     VALUES (?, ?, ?, 'bank', 'pending_review', 0, ?, ?, ?)`,
    [
      userId,
      plan,
      amount,
      cycle,
      `PENDING_${userId}_${Date.now()}`,
      JSON.stringify(snapshot)
    ]
  );

  const paymentId = result.insertId;
  const content = buildPaymentNote(userId, paymentId);

  await connection.execute(
    `UPDATE payments
     SET content = ?
     WHERE id = ?`,
    [content, paymentId]
  );

  return {
    paymentId,
    content
  };
}

/* Tạo thông tin snapshot cho giao dịch nâng cấp PRO lên VIP. */
function buildUpgradeSnapshot(quote) {
  const transactions = quote.transactions || [];

  const totalPaid = transactions.reduce(
    (sum, item) => sum + Number(item.amount),
    0
  );

  const totalDurationMs = transactions.reduce(
    (sum, item) => sum + (item.expireMs - item.startMs),
    0
  );

  const planStartMs = transactions.length
    ? Math.min(...transactions.map(item => item.startMs))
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
      paymentId: item.source === "bank" ? Number(item.id) : null,
      exchangeId: item.source === "credits" ? Number(item.id) : null,
      paid: Number(item.amount),
      startMs: item.startMs,
      endMs: item.expireMs,
      credit: Number(item.remainingValue)
    }))
  };
}

// =====================================================
// CREATE PAYMENT
// =====================================================
router.post("/create-payment", auth, async (req, res) => {
  let connection;

  try {
    const userId = Number(req.user?.id);

    const planKey = String(
      req.body?.plan || ""
    ).trim().toLowerCase();

    const cycle = String(
      req.body?.cycle || "month"
    ).trim().toLowerCase();

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(401).json({
        error: "Invalid user"
      });
    }

    const planData = getPlan(planKey);

    if (!planData || !["pro", "vip"].includes(planKey)) {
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

    /* Khóa tài khoản để tránh hai giao dịch nâng cấp chạy đồng thời. */
    const [users] = await connection.execute(
      `SELECT
          id,
          plan,
          cycle,
          expire_at,
          UNIX_TIMESTAMP(expire_at) * 1000 AS expire_ms,
          UNIX_TIMESTAMP(NOW(3)) * 1000 AS now_ms,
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

    const currentPlan = String(
      user.plan || "free"
    ).toLowerCase();

    const isActive = Boolean(user.is_active);

    let paymentType = "purchase";
    let amount = getPlanPrice(planKey, cycle);

    let snapshot = {
      type: "purchase",
      plan: planKey,
      cycle,
      amount
    };

    /* Không cho phép VIP chuyển xuống PRO khi còn hạn. */
    if (
      isActive &&
      currentPlan === "vip" &&
      planKey === "pro"
    ) {
      throw new Error("VIP_TO_PRO_NOT_ALLOWED");
    }

    /* Gia hạn PRO. */
    if (
      isActive &&
      currentPlan === "pro" &&
      planKey === "pro"
    ) {
      paymentType = "renewal";

      snapshot.type = "renewal";
    }

    /* Gia hạn VIP. */
    else if (
      isActive &&
      currentPlan === "vip" &&
      planKey === "vip"
    ) {
      paymentType = "renewal";

      snapshot.type = "renewal";
    }

    /* Nâng cấp PRO lên VIP: sử dụng công thức chung. */
    else if (
      isActive &&
      currentPlan === "pro" &&
      planKey === "vip"
    ) {
      const currentCycle = String(
        user.cycle || "month"
      ).toLowerCase();

      if (cycle !== currentCycle) {
        throw new Error("UPGRADE_CYCLE_MISMATCH");
      }

      const vipPrice = getPlanPrice("vip", cycle);

      const quote = await getPlanUpgradeQuote(
        connection,
        {
          userId,
          cycle,
          vipPrice
        }
      );

      snapshot = buildUpgradeSnapshot(quote);

      amount = snapshot.amount;
      paymentType = "upgrade";
    }

    /* Không cho phép những trường hợp đổi gói chưa được hỗ trợ. */
    else if (isActive && currentPlan !== "free") {
      throw new Error("UNSUPPORTED_PLAN_CHANGE");
    }

    /*
     * Tìm giao dịch cũ cùng loại và cùng báo giá
     * trong vòng 15 phút.
     */
    const [pendingRows] = await connection.execute(
      `SELECT
          id,
          amount,
          content,
          plan,
          cycle,
          plan_snapshot
       FROM payments
       WHERE user_id = ?
         AND plan = ?
         AND cycle = ?
         AND status IN ('pending', 'pending_review')
         AND created_at >= NOW() - INTERVAL 15 MINUTE
       ORDER BY id DESC
       FOR UPDATE`,
      [
        userId,
        planKey,
        cycle
      ]
    );

    const matchingRows = pendingRows.filter(row => {
      const oldSnapshot = parseSnapshot(
        row.plan_snapshot
      );

      const oldType = oldSnapshot.type || "purchase";

      if (oldType !== paymentType) {
        return false;
      }

      if (Number(row.amount) !== Number(amount)) {
        return false;
      }

      if (paymentType === "upgrade") {
        return (
          Number(oldSnapshot.originalExpireMs) ===
            Number(snapshot.originalExpireMs) &&
          Number(oldSnapshot.appliedProCredit) ===
            Number(snapshot.appliedProCredit)
        );
      }

      return true;
    });

    const existing = matchingRows[0] || null;

    /* Hủy các đơn cùng loại nhưng có báo giá cũ. */
    for (const row of pendingRows) {
      const oldSnapshot = parseSnapshot(
        row.plan_snapshot
      );

      const oldType = oldSnapshot.type || "purchase";

      if (
        oldType === paymentType &&
        (!existing || Number(row.id) !== Number(existing.id))
      ) {
        await connection.execute(
          `UPDATE payments
           SET status = 'cancelled'
           WHERE id = ?
             AND status IN ('pending', 'pending_review')`,
          [row.id]
        );
      }
    }

    /*
     * PRO credit đủ thanh toán VIP:
     * vẫn tạo yêu cầu 0 đồng để Admin xác nhận.
     */
    if (
      paymentType === "upgrade" &&
      amount === 0
    ) {
      const zeroAmountSnapshot = {
        ...snapshot,
        paidByProCredit: true,
        requiresAdminApproval: true
      };

      let created;

      if (existing) {
        await connection.execute(
          `UPDATE payments
          SET plan_snapshot = ?
          WHERE id = ?
            AND user_id = ?
            AND status IN ('pending', 'pending_review')`,
          [
            JSON.stringify(zeroAmountSnapshot),
            existing.id,
            userId
          ]
        );

        created = {
          paymentId: existing.id,
          content: existing.content
        };
      } else {
        created = await createPaymentRecord(connection, {
          userId,
          plan: "vip",
          cycle,
          amount: 0,
          snapshot: zeroAmountSnapshot
        });
      }

      await connection.commit();

      return res.json({
        success: true,
        paymentId: created.paymentId,
        amount: 0,
        content: created.content,
        plan: "vip",
        cycle,
        paymentType: "upgrade",
        paidByProCredit: true,
        requiresAdminApproval: true,
        message: "Your upgrade request is waiting for admin approval."
      });
    }

    const bank = getBankInfo();

    let paymentId;
    let content;
    let paymentAmount = amount;

    if (existing) {
      paymentId = existing.id;
      content = existing.content;
      paymentAmount = Number(existing.amount);
    } else {
      const created = await createPaymentRecord(
        connection,
        {
          userId,
          plan: planKey,
          cycle,
          amount,
          snapshot
        }
      );

      paymentId = created.paymentId;
      content = created.content;
    }

    await connection.commit();

    const qrUrl =
      `https://img.vietqr.io/image/${process.env.BANK_ID}-${bank.account}-print.png` +
      `?amount=${paymentAmount}&addInfo=${encodeURIComponent(content)}`;

    return res.json({
      paymentId,
      amount: paymentAmount,
      content,
      qrUrl,
      bank,
      plan: planKey,
      cycle,
      paymentType
    });

  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "PAYMENT ROLLBACK ERROR:",
          rollbackError
        );
      }
    }

    const messages = {
      USER_NOT_FOUND: [
        404,
        "User not found"
      ],

      VIP_TO_PRO_NOT_ALLOWED: [
        400,
        "VIP plan cannot be downgraded to PRO"
      ],

      UPGRADE_CYCLE_MISMATCH: [
        400,
        "Upgrade must use the current subscription cycle"
      ],

      PRO_SUBSCRIPTION_EXPIRED: [
        400,
        "PRO subscription has expired"
      ],

      USER_NOT_ON_PRO_PLAN: [
        400,
        "User is not currently on PRO"
      ],

      PLAN_CYCLE_MISMATCH: [
        400,
        "Current PRO subscription cycle does not match"
      ],

      PRO_HISTORY_NOT_FOUND: [
        400,
        "Cannot calculate upgrade without valid PRO transaction history"
      ],

      PRO_HISTORY_CHAIN_AMBIGUOUS: [
        400,
        "PRO transaction history is ambiguous. Please contact support."
      ],

      INVALID_PRO_PAYMENT_HISTORY: [
        400,
        "Invalid PRO payment history"
      ],

      INVALID_BANK_AMOUNT: [
        400,
        "Invalid Bank transaction amount in PRO history"
      ],

      INVALID_CREDITS_AMOUNT: [
        400,
        "Invalid Credits transaction amount in PRO history"
      ],

      INVALID_UPGRADE_QUOTE: [
        400,
        "Invalid upgrade quote"
      ],

      UNSUPPORTED_PLAN_CHANGE: [
        400,
        "Unsupported plan change"
      ],
      PRO_HISTORY_CHAIN_INCOMPLETE: [
        400,
        "PRO transaction history is incomplete. Please contact support."
      ],
    };

    const [status, message] = messages[err.message] || [
      500,
      err.message || "Payment creation failed"
    ];

    console.error("CREATE PAYMENT ERROR:", err);

    return res.status(status).json({
      error: message,
      code: err.message
    });

  } finally {
    if (connection) {
      connection.release();
    }
  }
});


// =====================================================
// PAYMENT STATUS - ĐỌC TRẠNG THÁI THẬT TỪ DATABASE
// =====================================================
router.get("/payment-status/:paymentId", auth, async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    const paymentId = Number(req.params.paymentId);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(401).json({
        error: "Invalid user"
      });
    }

    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      return res.status(400).json({
        error: "Invalid payment ID"
      });
    }

    const [rows] = await db.execute(
      `SELECT
          id,
          user_id,
          plan,
          cycle,
          amount,
          status,
          approved_by_admin,
          paid_at,
          created_at,
          method,
          currency,
          amount_usd,
          paypal_capture_id,
          verified_at
       FROM payments
       WHERE id = ?
         AND user_id = ?
       LIMIT 1`,
      [
        paymentId,
        userId
      ]
    );

    if (!rows.length) {
      return res.status(404).json({
        error: "Payment not found"
      });
    }

    const payment = rows[0];

    return res.json({
      success: true,
      paymentId: Number(payment.id),
      plan: payment.plan,
      cycle: payment.cycle,
      amount: Number(payment.amount),
      status: payment.status,
      approvedByAdmin: Number(payment.approved_by_admin),
      paidAt: payment.paid_at,
      createdAt: payment.created_at,

      // Payment verification
      method: payment.method,
      currency: payment.currency,
      amountUsd: payment.amount_usd,
      paypalCaptureId: payment.paypal_capture_id,
      verifiedAt: payment.verified_at
    });

  } catch (err) {
    console.error("PAYMENT STATUS ERROR:", err);

    return res.status(500).json({
      error: "Unable to retrieve payment status"
    });
  }
});

module.exports = router;
