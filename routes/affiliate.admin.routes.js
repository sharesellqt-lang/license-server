
"use strict";

const express = require("express");
const router = express.Router();

const db = require("../db");
const auth = require("../middleware/auth");
const requireContributorPermission = require("../middleware/requireContributorPermission");

const productService = require("../services/affiliate.product.service");
const reportService = require("../services/affiliate.report.service");
const attributionService = require("../services/affiliate.attribution.service");
const productImportService = require("../services/affiliate.product-import.service");
const carouselService = require("../services/affiliate.carousel.service");
const applicationService = require("../services/affiliate.application.service");
const settlementService = require("../services/affiliate.settlement.service");
const commissionService = require("../services/affiliate.commission.service");
const {
  uploadAffiliateReport
} = require("../middleware/affiliate.upload.middleware");

const {
  parseAffiliateReportFile
} = require("../services/affiliate.file-parser.service");

router.use(auth);

// =====================================================
// AFFILIATE APPLICATIONS
// Chỉ Admin có affiliate.manage được quản lý hồ sơ.
// =====================================================

// GET /applications
router.get(
    "/applications",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await applicationService.getApplications(
                req.query
            );

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// GET /applications/:id
router.get(
    "/applications/:id",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const application =
                await applicationService.getApplicationDetail(
                    req.params.id
                );

            return res.json({
                success: true,
                application
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// POST /applications/:id/approve
router.post(
    "/applications/:id/approve",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await applicationService.approveApplication(
                req.params.id,
                req.user.id,
                req.body?.adminNote ?? null,
                auditInfo(req)
            );

            // Quyền tạo link bị xung đột với quyền đã tồn tại.
            // Không tự động ghi đè quyền thủ công.
            if (result.permissionGrantStatus === "manual_conflict") {
                return res.status(409).json({
                    success: false,
                    code: "AFFILIATE_PERMISSION_MANUAL_CONFLICT",
                    message: "Không thể cấp quyền tự động do xung đột với quyền hiện có. Vui lòng kiểm tra và xử lý quyền của tài khoản.",
                    ...result
                });
            }

            return res.json({
                success: true,
                message: "Đã duyệt hồ sơ đăng ký tiếp thị Affiliate",
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// POST /applications/:id/reject
router.post(
    "/applications/:id/reject",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await applicationService.rejectApplication(
                req.params.id,
                req.user.id,
                req.body?.rejectionReason,
                req.body?.adminNote ?? null,
                auditInfo(req)
            );

            return res.json({
                success: true,
                message: "Đã từ chối hồ sơ đăng ký tiếp thị Affiliate",
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// =====================================================
// HELPERS
// =====================================================

function auditInfo(req) {
    return {
        ipAddress: req.ip,
        userAgent: req.get("user-agent") || null
    };
}

function positiveId(value, error = "INVALID_AFFILIATE_NETWORK_ID") {
    const id = String(value ?? "").trim();

    if (!/^[1-9]\d*$/.test(id)) {
        throw new Error(error);
    }

    return id;
}

function optionalPositiveId(value, error) {
    if (value === undefined || value === null || value === "") {
        return null;
    }

    return positiveId(value, error);
}

function pagination(query = {}) {
    const parseInteger = (value, fallback, min, max, error) => {
        if (value === undefined || value === "") {
            return fallback;
        }

        const raw = String(value).trim();

        if (!/^\d+$/.test(raw)) {
            throw new Error(error);
        }

        const number = Number(raw);

        if (!Number.isSafeInteger(number) || number < min || number > max) {
            throw new Error(error);
        }

        return number;
    };

    const page = parseInteger(
        query.page,
        1,
        1,
        1000000,
        "INVALID_PAGINATION_PAGE"
    );

    const limit = parseInteger(
        query.limit,
        20,
        1,
        1000,
        "INVALID_PAGINATION_LIMIT"
    );

    return {
        page,
        limit,
        offset: (page - 1) * limit
    };
}

function optionalEnum(value, allowed, error) {
    if (value === undefined || value === null || value === "") {
        return null;
    }

    const normalized = String(value).trim().toLowerCase();

    if (!allowed.includes(normalized)) {
        throw new Error(error);
    }

    return normalized;
}

function optionalText(value, maxLength, error) {
    if (value === undefined || value === null || value === "") {
        return null;
    }

    const result = String(value).trim();

    if (!result || result.length > maxLength) {
        throw new Error(error);
    }

    return result;
}


function sendError(res, error) {
    const code = error.message || "AFFILIATE_OPERATION_FAILED";

    const badRequestErrors = [
        "INVALID_AFFILIATE_NETWORK_ID",
        "INVALID_AFFILIATE_PRODUCT_ID",
        "INVALID_AFFILIATE_CATEGORY_ID",
        "INVALID_AFFILIATE_ORDER_ID",
        "INVALID_AFFILIATE_CLICK_CODE",
        "INVALID_ACTOR_USER_ID",
        "INVALID_AFFILIATE_SYNC_TYPE",
        "INVALID_PAGINATION_PAGE",
        "INVALID_PAGINATION_LIMIT",
        "INVALID_SYNC_STATUS",
        "INVALID_SYNC_DATA_TYPE",
        "INVALID_ORDER_ATTRIBUTION_STATUS",
        "INVALID_ORDER_PAYMENT_STATUS",
        "INVALID_ORDER_STATUS",
        "INVALID_COMMISSION_EVENT_TYPE",
        "INVALID_COMMISSION_STATUS",
        "INVALID_COMMISSION_ORDER_ID",
        "INVALID_SEARCH_KEYWORD",
        "AFFILIATE_REPORT_EMPTY",
        "AFFILIATE_NETWORK_REQUIRED",
        "AFFILIATE_IMPORT_DATA_REQUIRED",
        "AFFILIATE_IMPORT_TOO_MANY_ROWS",
        "AFFILIATE_IMPORT_DUPLICATE_ROW",
        "AFFILIATE_ORDER_IDENTIFIER_REQUIRED",
        "INVALID_PRODUCT_TITLE",
        "INVALID_PRODUCT_PRICE",
        "INVALID_PRODUCT_CURRENCY",
        "INVALID_PRODUCT_URL",
        "INVALID_PRODUCT_STATUS",
        "INVALID_PRODUCT_SOURCE_TYPE",
        "INVALID_PRODUCT_TEXT_LENGTH",
        "INVALID_PRODUCT_IMPORT_ROW",
        "INVALID_PRODUCT_IMAGE_URL",
        "INVALID_AFFILIATE_LINK",
        "INVALID_FINAL_URL",
        "INVALID_EXTERNAL_PRODUCT_ID",
        "INVALID_EXTERNAL_SKU_ID",
        "INVALID_CATEGORY_ID",
        "INVALID_NETWORK_ID",
        "AFFILIATE_SUB_ID_1_MISSING",
        "AFFILIATE_CLICK_TIME_MISSING",
        "AFFILIATE_CLICK_TIME_AMBIGUOUS",
        "AFFILIATE_CONVERSION_TIME_MISSING",
        "AFFILIATE_ORDER_PRODUCT_ID_MISSING",
        "INVALID_AFFILIATE_PAYOUT",
        "INVALID_AFFILIATE_PAYOUT_PRECISION",
        "INVALID_AFFILIATE_COMMISSION_TOTAL",
        "AFFILIATE_CATEGORY_INACTIVE",
        "AFFILIATE_CATEGORY_AMBIGUOUS",
        "INVALID_APPLICATION_STATUS",
        "INVALID_APPLICATION_SEARCH",
        "INVALID_APPLICATION_ID",
        "INVALID_USER_ID",
        "INVALID_APPLICATION_ADMIN_NOTE",
        "APPLICATION_REJECTION_REASON_REQUIRED",
        "INVALID_SYNC_DATE",
        "INVALID_SYNC_DATE_RANGE",
        "AFFILIATE_SETTLEMENT_REPORT_TYPE_REQUIRED",
        "AFFILIATE_SETTLEMENT_REPORT_TYPE_INVALID",
        "AFFILIATE_SETTLEMENT_HEADERS_INVALID",
        "AFFILIATE_SETTLEMENT_IMPORT_DATA_REQUIRED",
        "AFFILIATE_SETTLEMENT_IMPORT_TOO_MANY_ROWS",
        "AFFILIATE_SETTLEMENT_ROW_INVALID",
        "INVALID_AFFILIATE_HEADER_ROW",
        "AFFILIATE_SETTLEMENT_FILE_HASH_INVALID",
        "AFFILIATE_SETTLEMENT_PAYMENT_ADVICE_ID_REQUIRED",
        "AFFILIATE_SETTLEMENT_APPROVED_COMMISSION_REQUIRED",
        "AFFILIATE_SETTLEMENT_APPROVED_COMMISSION_INVALID",
        "AFFILIATE_SETTLEMENT_FINAL_AMOUNT_REQUIRED",
        "AFFILIATE_SETTLEMENT_FINAL_AMOUNT_INVALID",
        "AFFILIATE_SETTLEMENT_CURRENCY_INVALID",
        "AFFILIATE_SETTLEMENT_ADVICE_GENERATED_TIME_INVALID",
        "AFFILIATE_SETTLEMENT_STATUS_UPDATED_TIME_INVALID",
        "AFFILIATE_CONVERSION_PREVIEW_REQUIRED",
        "AFFILIATE_CONVERSION_FILE_CHANGED",
        "INVALID_AFFILIATE_SETTLEMENT_ID",
        "INVALID_AFFILIATE_SETTLEMENT_STATUS",
        "INVALID_AFFILIATE_SETTLEMENT_ITEM_STATUS",
        "INVALID_COMMISSION_ORDER_ID",
        "INVALID_AFFILIATE_ORDER_ID",
        "INVALID_AFFILIATE_SETTLEMENT_REVIEW_RESULT",
    ];

    const notFoundErrors = [
        "AFFILIATE_NETWORK_NOT_FOUND",
        "AFFILIATE_PRODUCT_NOT_FOUND",
        "AFFILIATE_CATEGORY_NOT_FOUND",
        "AFFILIATE_ORDER_NOT_FOUND",
        "AFFILIATE_CLICK_NOT_FOUND",
        "CAROUSEL_NOT_FOUND",
        "CATEGORY_NOT_FOUND",
        "NETWORK_NOT_FOUND",
        "CAROUSEL_PRODUCT_NOT_FOUND",
        "AFFILIATE_APPLICATION_NOT_FOUND",
        "AFFILIATE_SETTLEMENT_NOT_FOUND",
        "AFFILIATE_ORDER_SETTLEMENT_NOT_FOUND",
        "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_FOUND",
        "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_NOT_FOUND",
        
    ];

    const conflictErrors = [
        "AFFILIATE_PRODUCT_ALREADY_EXISTS",
        "AFFILIATE_PRODUCT_HAS_CLICKS",
        "AFFILIATE_PRODUCT_HAS_ORDERS",
        "CAROUSEL_SLUG_EXISTS",
        "AFFILIATE_SUB_ID_1_MISMATCH",
        "AFFILIATE_SUB_ID_3_MISMATCH",
        "AFFILIATE_SUB_ID_4_MISMATCH",
        "AFFILIATE_NETWORK_MISMATCH",
        "AFFILIATE_PRODUCT_MISMATCH",
        "AFFILIATE_SKU_MISMATCH",
        "AFFILIATE_CLICK_TIME_INVALID",
        "AFFILIATE_ORDER_ALREADY_ATTRIBUTED",
        "AFFILIATE_CLICK_NOT_ELIGIBLE",
        "AFFILIATE_ATTRIBUTION_NOT_VERIFIED",
        "AFFILIATE_COMMISSION_NOT_CONFIRMED",
        "UNSUPPORTED_AFFILIATE_CURRENCY",
        "AFFILIATE_COMMISSION_EVENT_DUPLICATE",
        "AFFILIATE_APPLICATION_NOT_PENDING",
        "AFFILIATE_SETTLEMENT_FILE_ALREADY_IMPORTED",
        "AFFILIATE_SETTLEMENT_ROW_DUPLICATE",
        "AFFILIATE_SETTLEMENT_REPORT_TYPE_AMBIGUOUS",

        // Commission recovery.
        "AFFILIATE_RECOVERY_RECONCILIATION_REQUIRED",

        // Settlement proof and order-level reconciliation.
        "AFFILIATE_ORDER_SETTLEMENT_NOT_CONFIRMED",
        "AFFILIATE_ORDER_SETTLEMENT_AMBIGUOUS",
        "AFFILIATE_ORDER_SETTLEMENT_CONFIRMATION_INVALID",
        "AFFILIATE_ORDER_SETTLEMENT_PROOF_MISSING",
        "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMBIGUOUS",
        "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_MATCHED",
        "AFFILIATE_ORDER_SETTLEMENT_AMOUNT_MISMATCH",
        "AFFILIATE_ORDER_SETTLEMENT_CURRENCY_INVALID",
        "AFFILIATE_ORDER_SETTLEMENT_ITEM_CURRENCY_INVALID",
        "AFFILIATE_ORDER_SETTLEMENT_PAYOUT_INVALID",
        "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID",

        // Settlement confirmation actions.
        "AFFILIATE_SETTLEMENT_ALREADY_CONFIRMED",
        "AFFILIATE_SETTLEMENT_ALREADY_REJECTED",
        "AFFILIATE_SETTLEMENT_CONFIRMATION_REQUIRED",
        "AFFILIATE_SETTLEMENT_PROOF_REFERENCE_REQUIRED",
        "AFFILIATE_SETTLEMENT_CONFIRMATION_NOTE_REQUIRED",
        "AFFILIATE_SETTLEMENT_REJECTION_REASON_REQUIRED",
        "AFFILIATE_SETTLEMENT_NOT_READY_FOR_CONFIRMATION",
        "AFFILIATE_ATTRIBUTION_CLICK_REQUIRED",
        // Order-level eligibility.
        "ORDER_PAYMENT_NOT_CONFIRMED",
        "ORDER_VALIDITY_NOT_VALID",
        "ORDER_IS_TERMINAL",
        "AFFILIATE_ORDER_PAYMENT_ALREADY_CONFIRMED",
        "AFFILIATE_ORDER_PAYMENT_NOT_READY",
        "AFFILIATE_ORDER_PAYMENT_EVIDENCE_MISSING",
        "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_INVALID",
        "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_AMBIGUOUS",
        "AFFILIATE_SETTLEMENT_REPORT_PAIR_NOT_MATCHED",
        "ORDER_PAYMENT_CONFIRMATION_REQUIRED",
        "ORDER_PAYMENT_CONFIRMATION_CONFLICT",
        "ORDER_PAYMENT_CONFIRMATION_INVALID",
    ];

    let status = 500;

    if (badRequestErrors.includes(code)) {
        status = 400;
    } else if (notFoundErrors.includes(code)) {
        status = 404;
    } else if (conflictErrors.includes(code)) {
        status = 409;
    }

    return res.status(status).json({
    success: false,
    code,
    message: status === 500
        ? "Affiliate operation failed"
        : (error.userMessage || code),
    userMessage: error.userMessage || null
});
}

function parseDecimalMinor(
    value,
    errorCode = "INVALID_AFFILIATE_PAYOUT"
) {
    const raw = String(value ?? "").trim();

    if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
        throw new Error(errorCode);
    }

    const [whole, fraction = ""] = raw.split(".");

    const result =
        BigInt(whole) * 100n +
        BigInt(fraction.padEnd(2, "0"));

    if (result <= 0n) {
        throw new Error(errorCode);
    }

    return result;
}


async function getCommissionOrderContext(orderId) {
    const [rows] = await db.execute(
        `SELECT
            o.id,
            o.network_id,
            n.code AS network_code,
            o.external_checkout_id,
            o.external_sub_order_id,
            o.product_name,
            o.order_status,
            o.returned_time,
            o.currency,
            o.payout,
            o.validity,
            o.payment_status,
            o.payment_advice_id,
            o.payment_bill_period,
            o.sub_id_1,
            o.click_id,
            o.attribution_status,

            c.id AS attributed_click_id,
            c.user_id AS attributed_user_id,
            c.network_id AS attributed_network_id,
            c.click_code AS attributed_click_code,
            c.tracking_sub_id AS attributed_tracking_sub_id

         FROM affiliate_orders o
         JOIN affiliate_networks n
            ON n.id = o.network_id
         LEFT JOIN affiliate_clicks c
            ON c.id = o.click_id
         WHERE o.id = ?
         LIMIT 1`,
        [orderId]
    );

    const order = rows[0];

    if (!order) {
        throw new Error("AFFILIATE_ORDER_NOT_FOUND");
    }

    const reasons = [];

    const paymentStatus = String(order.payment_status || "")
        .trim()
        .toLowerCase();

    const validity = String(order.validity || "")
        .trim()
        .toLowerCase();

    const orderStatus = String(order.order_status || "")
        .trim()
        .toLowerCase();

    const currency = String(order.currency || "")
        .trim()
        .toUpperCase();

    const networkCode = String(order.network_code || "")
        .trim()
        .toLowerCase();

    const paymentAdviceId = String(order.payment_advice_id || "")
        .trim();

    const orderClickCode = String(order.sub_id_1 || "").trim();
    const clickCode = String(order.attributed_click_code || "").trim();
    const trackingSubId = String(
        order.attributed_tracking_sub_id || ""
    ).trim();

    const terminalStatuses = [
        "cancelled",
        "canceled",
        "returned",
        "refunded",
        "rejected",
        "invalid"
    ];

    // 1. Click và User Attribution.
    if (
        !order.click_id ||
        !order.attributed_click_id ||
        !order.attributed_user_id
    ) {
        reasons.push("AFFILIATE_ATTRIBUTION_CLICK_REQUIRED");
    }

    if (order.attribution_status !== "verified") {
        reasons.push("AFFILIATE_ATTRIBUTION_NOT_VERIFIED");
    }

    if (
        !order.attributed_network_id ||
        String(order.attributed_network_id) !==
            String(order.network_id)
    ) {
        reasons.push("AFFILIATE_NETWORK_MISMATCH");
    }

    const clickCodeMatched = Boolean(
        orderClickCode &&
        (
            orderClickCode === trackingSubId ||
            orderClickCode === clickCode
        )
    );

    if (!clickCodeMatched) {
        reasons.push("AFFILIATE_SUB_ID_1_MISMATCH");
    }

    // 2. Trạng thái Order.
    if (paymentStatus !== "paid") {
        reasons.push("ORDER_PAYMENT_NOT_CONFIRMED");
    }

    if (validity !== "valid") {
        reasons.push("ORDER_VALIDITY_NOT_VALID");
    }

    if (
        terminalStatuses.includes(orderStatus) ||
        order.returned_time
    ) {
        reasons.push("ORDER_IS_TERMINAL");
    }

    // 3. Currency và payout.
    if (currency !== "VND") {
        reasons.push("UNSUPPORTED_AFFILIATE_CURRENCY");
    }

    let payoutMinor = null;

    try {
        payoutMinor = parseDecimalMinor(
            order.payout,
            "INVALID_AFFILIATE_PAYOUT"
        );
    } catch {
        reasons.push("INVALID_AFFILIATE_PAYOUT");
    }

    let settlement = null;

    // 4. Tìm Settlement và Settlement Item của chính Order.
    // Settlement không cần status = confirmed.
    if (
        networkCode !== "lazada" ||
        !paymentAdviceId
    ) {
        reasons.push("AFFILIATE_ORDER_SETTLEMENT_NOT_FOUND");
    } else {
        const [settlementRows] = await db.execute(
            `SELECT
                s.id,
                s.network_id,
                s.payment_advice_id,
                s.currency,
                s.status,
                s.raw_data,
                si.id AS settlement_item_id,
                si.amount AS settlement_item_amount,
                si.currency AS settlement_item_currency,
                si.reconciliation_status
             FROM affiliate_settlements s
             JOIN affiliate_settlement_items si
                ON si.settlement_id = s.id
             WHERE s.network_id = ?
               AND s.payment_advice_id = ?
               AND si.order_id = ?
             ORDER BY s.id DESC, si.id DESC
             LIMIT 2`,
            [
                order.network_id,
                paymentAdviceId,
                order.id
            ]
        );

        if (!settlementRows.length) {
            reasons.push(
                "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_FOUND"
            );
        } else if (settlementRows.length !== 1) {
            reasons.push(
                "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMBIGUOUS"
            );
        } else {
            const row = settlementRows[0];

            let rawData = {};

            try {
                rawData = typeof row.raw_data === "object"
                    ? row.raw_data || {}
                    : JSON.parse(row.raw_data || "{}");
            } catch {
                rawData = {};
            }

            if (
                String(row.currency || "").trim().toUpperCase() !== "VND"
            ) {
                reasons.push(
                    "AFFILIATE_ORDER_SETTLEMENT_CURRENCY_INVALID"
                );
            }

            if (
                row.reconciliation_status !== "matched"
            ) {
                reasons.push(
                    "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_MATCHED"
                );
            }

            if (
                String(row.settlement_item_currency || "")
                    .trim()
                    .toUpperCase() !== "VND"
            ) {
                reasons.push(
                    "AFFILIATE_ORDER_SETTLEMENT_ITEM_CURRENCY_INVALID"
                );
            }

            try {
                const itemAmountMinor = parseDecimalMinor(
                    row.settlement_item_amount,
                    "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID"
                );

                if (
                    payoutMinor === null ||
                    itemAmountMinor !== payoutMinor
                ) {
                    reasons.push(
                        "AFFILIATE_ORDER_SETTLEMENT_AMOUNT_MISMATCH"
                    );
                }
            } catch {
                reasons.push(
                    "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID"
                );
            }

            // Kiểm tra báo cáo Bill ↔ Advice đã đối soát.
            if (rawData.reportPairMatched !== true) {
                reasons.push(
                    "AFFILIATE_SETTLEMENT_REPORT_PAIR_NOT_MATCHED"
                );
            }

            settlement = {
                id: row.id,
                status: row.status,
                settlementItemId: row.settlement_item_id,
                actualPaymentConfirmed: false
            };

    // 5. Bằng chứng thanh toán phải thuộc đúng Order và Settlement.
const [confirmationRows] = await db.execute(
    `SELECT
        id,
        order_id,
        settlement_id,
        payment_status,
        proof_reference,
        confirmation_note,
        confirmed_by,
        confirmed_at,
        status
     FROM affiliate_order_payment_confirmations
     WHERE order_id = ?
       AND settlement_id = ?
       AND status = 'confirmed'
     ORDER BY id DESC
     LIMIT 2`,
    [order.id, row.id]
);

if (confirmationRows.length !== 1) {
    throw new Error(
        confirmationRows.length === 0
            ? "ORDER_PAYMENT_CONFIRMATION_REQUIRED"
            : "ORDER_PAYMENT_CONFIRMATION_CONFLICT"
    );
}

const confirmation = confirmationRows[0];

if (
    String(confirmation.payment_status || "").trim().toUpperCase() !== "PAID" ||
    !String(confirmation.proof_reference || "").trim() ||
    !String(confirmation.confirmation_note || "").trim() ||
    !confirmation.confirmed_by ||
    !confirmation.confirmed_at
) {
    throw new Error("ORDER_PAYMENT_CONFIRMATION_INVALID");
}

            if (!confirmationRows.length) {
                reasons.push("ORDER_PAYMENT_EVIDENCE_MISSING");
            } else if (confirmationRows.length !== 1) {
                reasons.push(
                    "ORDER_PAYMENT_CONFIRMATION_AMBIGUOUS"
                );
            } else {
                const confirmation = confirmationRows[0];

                const validConfirmation = Boolean(
                    String(confirmation.order_id) === String(order.id) &&
                    String(confirmation.settlement_id) === String(row.id) &&
                    String(confirmation.payment_status || "")
                        .trim()
                        .toLowerCase() === "paid" &&
                    String(confirmation.proof_reference || "").trim() &&
                    String(confirmation.confirmation_note || "").trim() &&
                    confirmation.confirmed_by &&
                    confirmation.confirmed_at
                );

                if (!validConfirmation) {
                    reasons.push(
                        "ORDER_PAYMENT_CONFIRMATION_INVALID"
                    );
                } else if (reasons.length === 0) {
                    settlement.actualPaymentConfirmed = true;
                    settlement.paymentConfirmation = {
                        id: confirmation.id,
                        confirmedBy: confirmation.confirmed_by,
                        confirmedAt: confirmation.confirmed_at,
                        proofReference: confirmation.proof_reference
                    };
                }
            }
        }
    }

    return {
        order,
        settlement,
        eligibility: {
            eligible: reasons.length === 0,
            reasons
        }
    };
}


// =====================================================
// PRODUCTS
// =====================================================

router.get(
    "/products",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const result = await productService.getAdminProducts(req.query);

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.get(
    "/products/:id",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const product = await productService.getProductDetail(
                req.params.id,
                { includeInactive: true }
            );

            return res.json({
                success: true,
                product
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.post(
    "/products",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const product = await productService.createProduct(
                req.body,
                req.user.id,
                auditInfo(req)
            );

            return res.status(201).json({
                success: true,
                product
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);


// =====================================================
// BULK APPROVE PRODUCTS
// =====================================================

router.put(
    "/products/bulk-approve",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await productService.bulkApproveProducts(
                req.body.ids,
                req.user.id,
                auditInfo(req)
            );

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.put(
    "/products/approve-all",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await productService.bulkApproveAllDraftProducts(
                req.body || {},
                req.user.id,
                auditInfo(req)
            );

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.put(
    "/products/:id",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const product = await productService.updateProduct(
                req.params.id,
                req.body,
                req.user.id,
                auditInfo(req)
            );

            return res.json({
                success: true,
                product
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);


// =====================================================
// DELETE PRODUCTS
// =====================================================

router.delete(
    "/products/bulk",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await productService.bulkDeleteProducts(
                req.body?.ids,
                req.user.id,
                auditInfo(req)
            );

            return res.json(result);
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.delete(
    "/products/:id",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await productService.deleteProduct(
                req.params.id,
                req.user.id,
                auditInfo(req)
            );

            return res.json(result);
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.put(
    "/products/:id/status",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const product = await productService.changeProductStatus(
                req.params.id,
                req.user.id,
                req.body.status,
                auditInfo(req)
            );

            return res.json({
                success: true,
                product
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// =====================================================
// PRODUCT IMPORT
// =====================================================

router.post(
    "/products/import/preview",
    requireContributorPermission("affiliate.sync"),
    async (req, res) => {
        try {
            if (
                !req.body ||
                typeof req.body !== "object" ||
                Array.isArray(req.body)
            ) {
                throw new Error("INVALID_PRODUCT_IMPORT_REQUEST");
            }

            if (
                !Array.isArray(req.body.rows) ||
                !req.body.rows.length
            ) {
                throw new Error("AFFILIATE_IMPORT_DATA_REQUIRED");
            }

            const result = await productImportService.previewProductsImport(
                req.body.rows,
                {
                    networkCode: req.body.networkCode,
                    networkId: req.body.networkId,
                    categoryId: req.body.categoryId
                }
            );

            return res.json(result);
        } catch (error) {
            return sendError(res, error);
        }
    }
);


router.post(
    "/products/import/commit",
    requireContributorPermission("affiliate.sync"),
    async (req, res) => {
        try {
            if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
                throw new Error("AFFILIATE_IMPORT_DATA_REQUIRED");
            }
 // KIỂM TRA ROWS TẠI ĐÂY
            if (!Array.isArray(req.body.rows) || !req.body.rows.length) {
                throw new Error("AFFILIATE_IMPORT_DATA_REQUIRED");
            }

            const result = await productImportService.commitProductsImport(
                req.body.rows,
                {
                    networkCode: req.body.networkCode,
                    networkId: req.body.networkId,
                    syncType: req.body.syncType || "csv_import",
                    categoryId: req.body.categoryId,
                    defaultStatus: req.body.status || "draft",
                    createdBy: req.user.id,
                    audit: auditInfo(req)
                }
            );

            return res.json(result);
        } catch (error) {
            return sendError(res, error);
        }
    }
);


// =====================================================
// CATEGORIES
// =====================================================

router.get(
    "/categories",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const categories = await productService.getCategories({
                includeInactive: true
            });

            return res.json({
                success: true,
                categories
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);


router.post(
    "/categories",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const category = await productService.createCategory(
                req.body,
                req.user.id,
                auditInfo(req)
            );

            return res.status(201).json({
                success: true,
                category
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.put(
    "/categories/:id",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const category = await productService.updateCategory(
                req.params.id,
                req.body,
                req.user.id,
                auditInfo(req)
            );

            return res.json({
                success: true,
                category
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.delete(
    "/categories/:id",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await productService.deleteCategory(
                req.params.id,
                req.user.id,
                auditInfo(req)
            );

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// =====================================================
// CONVERSION REPORT IMPORT
// =====================================================

// POST /reports/conversions/upload/preview
router.post(
    "/reports/conversions/upload/preview",
    requireContributorPermission("affiliate.sync"),
    uploadAffiliateReport,
    async (req, res) => {
        try {
            const parserOptions = {};

            if (req.body?.sheetName) {
                parserOptions.sheetName = optionalText(
                    req.body.sheetName,
                    150,
                    "INVALID_AFFILIATE_SHEET_NAME"
                );
            }

            if (
                req.body?.headerRowIndex !== undefined &&
                req.body.headerRowIndex !== ""
            ) {
                const headerRowIndex = Number(req.body.headerRowIndex);

                if (
                    !Number.isSafeInteger(headerRowIndex) ||
                    headerRowIndex < 0
                ) {
                    throw new Error("INVALID_AFFILIATE_HEADER_ROW");
                }

                parserOptions.headerRowIndex = headerRowIndex;
            }

            const parsed = parseAffiliateReportFile(
                req.file,
                parserOptions
            );

            const preview = reportService.previewConversionReport(
                parsed.rows
            );

            return res.json({
                success: true,
                data: {
                    ...preview,
                    fileName: parsed.fileName,
                    fileType: parsed.fileType,
                    fileSize: parsed.fileSize,
                    fileHash: parsed.fileHash,
                    sheetName: parsed.sheetName,
                    headerRowNumber: parsed.headerRowNumber,
                    headers: parsed.headers,
                    normalizedHeaders: parsed.normalizedHeaders
                }
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// POST /reports/conversions/upload/import
router.post(
    "/reports/conversions/upload/import",
    requireContributorPermission("affiliate.sync"),
    uploadAffiliateReport,
    async (req, res) => {
        try {
            const expectedFileHash = String(
                req.body?.expectedFileHash || ""
            ).trim().toLowerCase();

            if (!/^[a-f0-9]{64}$/.test(expectedFileHash)) {
                throw new Error("AFFILIATE_CONVERSION_PREVIEW_REQUIRED");
            }

            const parserOptions = {};

            if (req.body?.sheetName) {
                parserOptions.sheetName = optionalText(
                    req.body.sheetName,
                    150,
                    "INVALID_AFFILIATE_SHEET_NAME"
                );
            }

            if (
                req.body?.headerRowIndex !== undefined &&
                req.body.headerRowIndex !== ""
            ) {
                const headerRowIndex = Number(req.body.headerRowIndex);

                if (
                    !Number.isSafeInteger(headerRowIndex) ||
                    headerRowIndex < 0
                ) {
                    throw new Error("INVALID_AFFILIATE_HEADER_ROW");
                }

                parserOptions.headerRowIndex = headerRowIndex;
            }

            const parsed = parseAffiliateReportFile(
                req.file,
                parserOptions
            );

            if (
                String(parsed.fileHash || "").toLowerCase() !==
                expectedFileHash
            ) {
                throw new Error("AFFILIATE_CONVERSION_FILE_CHANGED");
            }

            const fileType = String(parsed.fileType || "").toLowerCase();

            const syncType = fileType === "csv"
                ? "csv_import"
                : "excel_import";

            const result = await reportService.importConversionReport(
                parsed.rows,
                {
                    networkCode: "lazada",
                    syncType,
                    createdBy: req.user.id,
                    audit: auditInfo(req)
                }
            );

            return res.json({
                ...result,
                upload: {
                    fileName: parsed.fileName,
                    fileType: parsed.fileType,
                    fileSize: parsed.fileSize,
                    fileHash: parsed.fileHash,
                    totalRows: parsed.totalRows
                }
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.post(
    "/reports/conversions/import",
    requireContributorPermission("affiliate.sync"),
    async (req, res) => {
        try {
            if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
                throw new Error("AFFILIATE_IMPORT_DATA_REQUIRED");
            }

            const rows = req.body.rows;

            if (!Array.isArray(rows) || !rows.length) {
                throw new Error("AFFILIATE_IMPORT_DATA_REQUIRED");
            }

            const networkCode = optionalText(
                req.body.networkCode || "lazada",
                50,
                "AFFILIATE_NETWORK_REQUIRED"
            );

            const syncType = optionalEnum(
                req.body.syncType || "manual_import",
                [
                    "manual_import",
                    "csv_import",
                    "excel_import",
                    "api_sync"
                ],
                "INVALID_AFFILIATE_SYNC_TYPE"
            );

            const result = await reportService.importConversionReport(rows, {
                networkCode,
                syncType,
                createdBy: req.user.id,
                audit: auditInfo(req)
            });

            return res.json(result);
        } catch (error) {
            return sendError(res, error);
        }
    }
);


// =====================================================
// SYNC HISTORY
// =====================================================

router.get(
    "/sync-logs",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const { page, limit, offset } = pagination(req.query);
            const conditions = [];
            const params = [];

            const networkId = optionalPositiveId(
                req.query.networkId,
                "INVALID_AFFILIATE_NETWORK_ID"
            );

            const status = optionalEnum(
                req.query.status,
                ["running", "success", "partial", "failed"],
                "INVALID_SYNC_STATUS"
            );

            const dataType = optionalEnum(
                req.query.dataType,
                ["products", "conversions", "performance", "settlements"],
                "INVALID_SYNC_DATA_TYPE"
            );

            const syncType = optionalEnum(
                req.query.syncType,
                ["manual_import", "csv_import", "excel_import", "api_sync"],
                "INVALID_AFFILIATE_SYNC_TYPE"
            );

            const search = optionalText(
                req.query.search,
                150,
                "INVALID_SEARCH_KEYWORD"
            );

            const fromDate = optionalText(
                req.query.fromDate,
                10,
                "INVALID_SYNC_DATE"
            );

            const toDate = optionalText(
                req.query.toDate,
                10,
                "INVALID_SYNC_DATE"
            );

            const isValidDate = value => {
                if (!value) return true;
                if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

                const date = new Date(`${value}T00:00:00.000Z`);
                return !Number.isNaN(date.getTime()) &&
                    date.toISOString().slice(0, 10) === value;
            };

            if (!isValidDate(fromDate) || !isValidDate(toDate)) {
                throw new Error("INVALID_SYNC_DATE");
            }

            if (fromDate && toDate && fromDate > toDate) {
                throw new Error("INVALID_SYNC_DATE_RANGE");
            }

            if (networkId) {
                conditions.push("l.network_id = ?");
                params.push(networkId);
            }

            if (status) {
                conditions.push("l.status = ?");
                params.push(status);
            }

            if (dataType) {
                conditions.push("l.data_type = ?");
                params.push(dataType);
            }

            if (syncType) {
                conditions.push("l.sync_type = ?");
                params.push(syncType);
            }

            if (fromDate) {
                conditions.push("l.started_at >= ?");
                params.push(`${fromDate} 00:00:00`);
            }

            if (toDate) {
                conditions.push("l.started_at < DATE_ADD(?, INTERVAL 1 DAY)");
                params.push(toDate);
            }

            if (search) {
                conditions.push(`(
                    CAST(l.id AS CHAR) LIKE ?
                    OR n.code LIKE ?
                    OR n.name LIKE ?
                )`);

                const keyword = `%${search}%`;
                params.push(keyword, keyword, keyword);
            }

            const where = conditions.length
                ? `WHERE ${conditions.join(" AND ")}`
                : "";

            const [rows] = await db.execute(
                `SELECT
                    l.id,
                    l.network_id,
                    n.code AS network_code,
                    n.name AS network_name,
                    l.sync_type,
                    l.data_type,
                    l.status,
                    l.total_rows,
                    l.success_rows,
                    l.failed_rows,
                    l.error_message,
                    l.created_by,
                    l.started_at,
                    l.completed_at,
                    l.created_at
                 FROM affiliate_sync_logs l
                 JOIN affiliate_networks n
                    ON n.id = l.network_id
                 ${where}
                 ORDER BY l.id DESC
                 LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );

            const [countRows] = await db.execute(
                `SELECT COUNT(*) AS total
                 FROM affiliate_sync_logs l
                 JOIN affiliate_networks n
                    ON n.id = l.network_id
                 ${where}`,
                params
            );

            const [statRows] = await db.execute(
                `SELECT
                    COUNT(*) AS total,
                    COALESCE(SUM(l.status = 'running'), 0) AS running,
                    COALESCE(SUM(l.status = 'success'), 0) AS success,
                    COALESCE(SUM(l.status = 'partial'), 0) AS partial,
                    COALESCE(SUM(l.status = 'failed'), 0) AS failed,
                    COALESCE(SUM(l.total_rows), 0) AS totalRows,
                    COALESCE(SUM(l.success_rows), 0) AS successRows,
                    COALESCE(SUM(l.failed_rows), 0) AS failedRows
                 FROM affiliate_sync_logs l
                 JOIN affiliate_networks n
                    ON n.id = l.network_id
                 ${where}`,
                params
            );

            const total = Number(countRows[0]?.total || 0);
            const stats = statRows[0] || {};

            return res.json({
                success: true,
                logs: rows,
                statistics: {
                    total: Number(stats.total || 0),
                    running: Number(stats.running || 0),
                    success: Number(stats.success || 0),
                    partial: Number(stats.partial || 0),
                    failed: Number(stats.failed || 0),
                    totalRows: Number(stats.totalRows || 0),
                    successRows: Number(stats.successRows || 0),
                    failedRows: Number(stats.failedRows || 0)
                },
                pagination: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit)
                },
                filters: {
                    networkId,
                    status,
                    dataType,
                    syncType,
                    search,
                    fromDate,
                    toDate
                }
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// =====================================================
// AFFILIATE ORDERS
// =====================================================

router.get(
    "/orders",
    requireContributorPermission("affiliate.order.view"),
    async (req, res) => {
        try {
            const { page, limit, offset } = pagination(req.query);

            const conditions = [];
            const params = [];

            const networkId = optionalPositiveId(
                req.query.networkId,
                "INVALID_AFFILIATE_NETWORK_ID"
            );

            const attributionStatus = optionalEnum(
                req.query.attributionStatus,
                ["pending", "matched", "unmatched", "verified"],
                "INVALID_ORDER_ATTRIBUTION_STATUS"
            );

            const paymentStatus = optionalText(
                req.query.paymentStatus,
                100,
                "INVALID_ORDER_PAYMENT_STATUS"
            );

            const orderStatus = optionalText(
                req.query.orderStatus,
                100,
                "INVALID_ORDER_STATUS"
            );

            const search = optionalText(
                req.query.search,
                150,
                "INVALID_SEARCH_KEYWORD"
            );

            if (networkId) {
                conditions.push("o.network_id = ?");
                params.push(networkId);
            }

            if (attributionStatus) {
                conditions.push("o.attribution_status = ?");
                params.push(attributionStatus);
            }

            if (paymentStatus) {
                conditions.push("o.payment_status = ?");
                params.push(paymentStatus);
            }

            if (orderStatus) {
                conditions.push("o.order_status = ?");
                params.push(orderStatus);
            }

            if (search) {
                conditions.push(`(
                    o.external_checkout_id LIKE ?
                    OR o.external_sub_order_id LIKE ?
                    OR o.product_name LIKE ?
                )`);

                const keyword = `%${search}%`;

                params.push(keyword, keyword, keyword);
            }

            const where = conditions.length
                ? `WHERE ${conditions.join(" AND ")}`
                : "";

            const [rows] = await db.execute(
                `SELECT
                o.id,
                o.network_id,
                n.code AS network_code,
                o.external_checkout_id,
                o.external_sub_order_id,
                o.product_external_id,
                o.sku_external_id,
                o.product_name,
                o.order_status,
                o.platform,
                o.country,
                o.conversion_time,
                o.fulfilled_time,
                o.delivered_time,
                o.returned_time,
                o.order_amount,
                o.adjustment,
                o.currency,
                o.commission_rate,
                o.payout,
                o.payout AS expected_commission,
                o.validity,
                o.payment_status,
                o.payment_advice_id,
                o.payment_bill_period,
                o.attribution,
                o.aff_sub_id,
                o.sub_id_1,
                o.sub_id_2,
                o.sub_id_3,
                o.sub_id_4,
                o.sub_id_5,
                o.sub_id_6,
                o.click_id,
                o.attribution_status,
                c.click_code,
                c.user_id AS attributed_user_id,
                c.product_id AS attributed_product_id,
                c.network_id AS attributed_network_id,
                c.clicked_at AS attributed_clicked_at,
                c.attribution_status AS click_attribution_status,
                o.imported_at,
                o.created_at,
                o.updated_at
            FROM affiliate_orders o
            JOIN affiliate_networks n
                ON n.id = o.network_id
            LEFT JOIN affiliate_clicks c
                ON c.id = o.click_id
            ${where}
            ORDER BY o.id DESC
            LIMIT ? OFFSET ?`,
              [...params, limit, offset]
            );

            const [countRows] = await db.execute(
                `SELECT COUNT(*) AS total
                 FROM affiliate_orders o
                 ${where}`,
                params
            );

            const total = Number(countRows[0].total || 0);
            const orderIds = rows.map(order => order.id);

let auditMap = new Map();

if (orderIds.length) {
    const placeholders = orderIds.map(() => "?").join(",");

    const [auditRows] = await db.execute(
        `SELECT
            entity_id,
            new_data
         FROM contributor_audit_logs
         WHERE entity_type = ?
           AND action = ?
           AND entity_id IN (${placeholders})
         ORDER BY created_at DESC, id DESC`,
        [
            "affiliate_order",
            "affiliate_order.attributed",
            ...orderIds.map(String)
        ]
    );

    for (const audit of auditRows) {
        const orderId = String(audit.entity_id);

        // Giữ bản ghi mới nhất của mỗi Order.
        if (auditMap.has(orderId)) continue;

        let newData = audit.new_data;

        if (typeof newData === "string") {
            try {
                newData = JSON.parse(newData);
            } catch {
                newData = null;
            }
        }

        if (newData && typeof newData === "object") {
            auditMap.set(orderId, newData);
        }
    }
}

const orders = rows.map(order => {
    const auditData = auditMap.get(String(order.id)) || null;

    return {
        ...order,

        verification_details: auditData
            ? {
                ...auditData.verification,
                attribution_status: auditData.attributionStatus || null,
                source: auditData.source || null,
                click_id: auditData.clickId || null,
                click_code: auditData.clickCode || null,
                user_id: auditData.userId || null,
                product_id: auditData.productId || null,
                product_external_id: auditData.productExternalId || null,
                sku_external_id: auditData.skuExternalId || null
            }
            : null
    };

});

return res.json({
    success: true,
    orders,
    pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
    }
});
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// GET /commissions/orders/:id
// Xem điều kiện xử lý và lịch sử Commission của một Order.
router.get(
    "/commissions/orders/:id",
    requireContributorPermission("affiliate.order.view"),
    async (req, res) => {
        try {
            const orderId = positiveId(
                req.params.id,
                "INVALID_COMMISSION_ORDER_ID"
            );

            const { order, eligibility } =
                await getCommissionOrderContext(orderId);

            const [commissions] = await db.execute(
                `SELECT
                    id,
                    network_id,
                    order_id,
                    event_type,
                    amount,
                    currency,
                    status,
                    reward_transaction_id,
                    processed_at,
                    created_at
                 FROM affiliate_commissions
                 WHERE order_id = ?
                 ORDER BY id DESC`,
                [orderId]
            );

            return res.json({
                success: true,
                order,
                eligibility,
                commissions
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// POST /commissions/orders/:id/process
// Chỉ gọi Commission Service hiện có; không tự ghi Reward Ledger tại route.
router.post(
    "/commissions/orders/:id/process",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const orderId = positiveId(
                req.params.id,
                "INVALID_COMMISSION_ORDER_ID"
            );

            const { eligibility } =
                await getCommissionOrderContext(orderId);

            if (!eligibility.eligible) {
                return res.status(409).json({
                    success: false,
                    code: "AFFILIATE_COMMISSION_NOT_CONFIRMED",
                    message: "Order chưa đáp ứng điều kiện xử lý Commission.",
                    eligibility
                });
            }

            // Commission Service tự khóa Order, kiểm tra lại điều kiện,
            // xử lý idempotency và ghi Credits qua Reward Ledger.
            const result = await commissionService.processOrderCommission(
                orderId
            );

            return res.json({
                success: true,
                message: "Đã chạy xử lý Commission qua Affiliate Commission Service.",
                data: result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);
// =====================================================
// AFFILIATE COMMISSIONS
// =====================================================

router.get(
    "/commissions",
    requireContributorPermission("affiliate.order.view"),
    async (req, res) => {
        try {
            const { page, limit, offset } = pagination(req.query);

            const conditions = [];
            const params = [];

            const networkId = optionalPositiveId(
                req.query.networkId,
                "INVALID_AFFILIATE_NETWORK_ID"
            );

            const orderId = optionalPositiveId(
                req.query.orderId,
                "INVALID_COMMISSION_ORDER_ID"
            );

            const eventType = optionalEnum(
                req.query.eventType,
                ["commission", "adjustment", "reversal"],
                "INVALID_COMMISSION_EVENT_TYPE"
            );

            const status = optionalEnum(
                req.query.status,
                ["pending", "confirmed", "reversed"],
                "INVALID_COMMISSION_STATUS"
            );

            if (networkId) {
                conditions.push("c.network_id = ?");
                params.push(networkId);
            }

            if (eventType) {
                conditions.push("c.event_type = ?");
                params.push(eventType);
            }

            if (status) {
                conditions.push("c.status = ?");
                params.push(status);
            }

            if (orderId) {
                conditions.push("c.order_id = ?");
                params.push(orderId);
            }

            const where = conditions.length
                ? `WHERE ${conditions.join(" AND ")}`
                : "";

            const [rows] = await db.execute(
                `SELECT
                    c.id,
                    c.network_id,
                    n.code AS network_code,
                    c.order_id,
                    o.external_checkout_id,
                    o.external_sub_order_id,
                    o.product_name,
                    c.event_type,
                    c.amount,
                    c.currency,
                    c.status,
                    c.reward_transaction_id,
                    c.processed_at,
                    c.created_at,
                    o.attribution_status,
                    ac.user_id AS attributed_user_id
                 FROM affiliate_commissions c
                 JOIN affiliate_networks n
                    ON n.id = c.network_id
                 JOIN affiliate_orders o
                    ON o.id = c.order_id
                 LEFT JOIN affiliate_clicks ac
                    ON ac.id = o.click_id
                 ${where}
                 ORDER BY c.id DESC
                 LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );

            const [countRows] = await db.execute(
                `SELECT COUNT(*) AS total
                 FROM affiliate_commissions c
                 ${where}`,
                params
            );

            const total = Number(countRows[0].total || 0);

            return res.json({
                success: true,
                commissions: rows,
                pagination: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit)
                }
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// =====================================================
// ORDER ATTRIBUTION
// =====================================================

router.post(
    "/orders/:id/attribute",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const orderId = positiveId(
                req.params.id,
                "INVALID_AFFILIATE_ORDER_ID"
            );

            if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
                throw new Error("INVALID_AFFILIATE_CLICK_CODE");
            }

            const result = await attributionService.matchOrderToClick(
                orderId,
                req.body.clickCode,
                req.user.id,
                auditInfo(req)
            );

            return res.json(result);
        } catch (error) {
            return sendError(res, error);
        }
    }
);


// =====================================================
// AFFILIATE CAROUSELS
// =====================================================

// GET /carousels
router.get(
    "/carousels",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const result = await carouselService.getCarousels({
                status: req.query.status,
                search: req.query.search
            });

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// GET /carousels/:id
router.get(
    "/carousels/:id",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const carousel = await carouselService.getCarouselDetail(
                req.params.id
            );

            return res.json({
                success: true,
                carousel
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// GET /carousels/:id/products
// Dùng để xem trước danh sách sản phẩm theo cấu hình Carousel
router.get(
    "/carousels/:id/products",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const carousel = await carouselService.getCarouselDetail(
                req.params.id
            );

            const products = await carouselService.getCarouselProducts(
                carousel
            );

            return res.json({
                success: true,
                carousel: {
                    id: carousel.id,
                    name: carousel.name,
                    slug: carousel.slug,
                    display_mode: carousel.display_mode
                },
                products,
                total: products.length
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// POST /carousels
router.post(
    "/carousels",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const carousel = await carouselService.createCarousel(
                req.body || {},
                {
                    ...auditInfo(req),
                    actorUserId: req.user.id
                }
            );

            return res.status(201).json({
                success: true,
                carousel
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// PUT /carousels/:id
router.put(
    "/carousels/:id",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const carousel = await carouselService.updateCarousel(
                req.params.id,
                req.body || {},
                {
                    ...auditInfo(req),
                    actorUserId: req.user.id
                }
            );

            return res.json({
                success: true,
                carousel
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// DELETE /carousels/:id
router.delete(
    "/carousels/:id",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await carouselService.deleteCarousel(
                req.params.id,
                {
                    ...auditInfo(req),
                    actorUserId: req.user.id
                }
            );

            return res.json(result);
        } catch (error) {
            return sendError(res, error);
        }
    }
);

router.post(
    "/settlements/upload/preview",
    requireContributorPermission("affiliate.sync"),
    uploadAffiliateReport,
    async (req, res) => {
        try {
            const options = {};

            if (req.body.sheetName) {
                options.sheetName = req.body.sheetName;
            }

            if (req.body.headerRowIndex !== undefined &&
                req.body.headerRowIndex !== "") {
                const headerRowIndex = Number(req.body.headerRowIndex);

                if (!Number.isInteger(headerRowIndex) || headerRowIndex < 0) {
                    throw new Error("INVALID_AFFILIATE_HEADER_ROW");
                }

                options.headerRowIndex = headerRowIndex;
            }

            const parsed = parseAffiliateReportFile(req.file, options);

            const data = await settlementService.previewSettlementReport(
                parsed,
                {
                    networkCode: req.body.networkCode || "lazada"
                }
            );

            return res.json({
                success: true,
                message: "Đọc và kiểm tra báo cáo Settlement thành công.",
                data
            });
        } catch (error) {
            if (error.name === "AffiliateFileParserError") {
                return res.status(400).json({
                    success: false,
                    code: error.code,
                    message: error.message
                });
            }

            return sendError(res, error);
        }
    }
);

// POST /settlements/upload/import
router.post(
    "/settlements/upload/import",
    requireContributorPermission("affiliate.sync"),
    uploadAffiliateReport,
    async (req, res) => {
        try {
            const options = {};

            if (req.body.sheetName) {
                options.sheetName = req.body.sheetName;
            }

            if (req.body.headerRowIndex !== undefined &&
                req.body.headerRowIndex !== "") {
                const headerRowIndex = Number(req.body.headerRowIndex);

                if (!Number.isInteger(headerRowIndex) || headerRowIndex < 0) {
                    throw new Error("INVALID_AFFILIATE_HEADER_ROW");
                }

                options.headerRowIndex = headerRowIndex;
            }

            const parsed = parseAffiliateReportFile(req.file, options);
            const result = await settlementService.importSettlementReport(
                parsed,
                {
                    networkCode: req.body.networkCode || "lazada",
                    createdBy: req.user.id,
                    audit: auditInfo(req)
                }
            );

            return res.json({
                success: true,
                message: result.status === "empty"
                    ? "File hợp lệ nhưng không có dòng dữ liệu để nhập."
                    : "Import báo cáo Settlement thành công.",
                data: result
            });
        } catch (error) {
            if (error.name === "AffiliateFileParserError") {
                return res.status(400).json({
                    success: false,
                    code: error.code,
                    message: error.message
                });
            }

            return sendError(res, error);
        }
    }
);

router.post(
    "/settlements/reconcile",
    requireContributorPermission("affiliate.sync"),
    async (req, res) => {
        try {
            const result = await settlementService.reconcileSettlementImports({
                networkCode: req.body?.networkCode || "lazada",
                createdBy: req.user?.id || null
            });

            return res.json({
                success: true,
                message: "Đã hoàn tất đối soát Payment Bill và Payment Advice. Chưa xác nhận thanh toán hoặc cấp Affiliate Credits.",
                data: result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);


// =====================================================
// ORDER-LEVEL SETTLEMENT
// =====================================================

// POST /settlements/orders/reconcile
router.post(
    "/settlements/orders/reconcile",
    requireContributorPermission("affiliate.sync"),
    async (req, res) => {
        try {
            const body = req.body || {};

            const settlementId = optionalPositiveId(
                body.settlementId,
                "INVALID_AFFILIATE_SETTLEMENT_ID"
            );

            const networkCode = optionalText(
                body.networkCode || "lazada",
                50,
                "AFFILIATE_NETWORK_REQUIRED"
            );

            const result = await settlementService.reconcileSettlementOrders({
                settlementId,
                networkCode,
                createdBy: req.user.id
            });

            return res.json({
                success: true,
                message: "Đã hoàn tất liên kết Order với Payment Advice. Kết quả này chưa xác nhận thanh toán thực nhận và chưa cấp Affiliate Credits.",
                data: result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// GET /settlements/orders
router.get(
    "/settlements/orders",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const { page, limit } = pagination(req.query);

            const result = await settlementService.getSettlementOrders({
                page,
                limit,
                networkCode: optionalText(
                    req.query.networkCode || "lazada",
                    50,
                    "AFFILIATE_NETWORK_REQUIRED"
                ),
                settlementId: optionalPositiveId(
                    req.query.settlementId,
                    "INVALID_AFFILIATE_SETTLEMENT_ID"
                ),
                status: optionalEnum(
                    req.query.status,
                    ["pending", "matched", "unmatched", "conflict"],
                    "INVALID_AFFILIATE_SETTLEMENT_ITEM_STATUS"
                ),
                search: optionalText(
                    req.query.search,
                    150,
                    "INVALID_SEARCH_KEYWORD"
                )
            });

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// GET /settlements/orders/unlinked
router.get(
    "/settlements/orders/unlinked",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const { page, limit } = pagination(req.query);

            const result = await settlementService.getUnlinkedSettlementOrders({
                page,
                limit,
                networkCode: optionalText(
                    req.query.networkCode || "lazada",
                    50,
                    "AFFILIATE_NETWORK_REQUIRED"
                )
            });

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);



/* =========================
   ORDER PAYMENT CONFIRMATION
========================= */

// POST /settlements/orders/:orderId/payment-confirmation
router.post(
    "/settlements/orders/:orderId/payment-confirmation",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const orderId = positiveId(
                req.params.orderId,
                "INVALID_AFFILIATE_ORDER_ID"
            );

            const result = await settlementService.confirmOrderPayment(
                orderId,
                {
                    proofReference: req.body?.proofReference,
                    confirmationNote: req.body?.confirmationNote
                },
                req.user.id
            );

            return res.json({
                success: true,
                message: "AFFILIATE_ORDER_PAYMENT_CONFIRMED",
                data: result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// GET /settlements/orders/review
router.get(
    "/settlements/orders/review",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const { page, limit } = pagination(req.query);

            const result = await settlementService.getOrderPaymentReview({
                page,
                limit,
                networkCode: optionalText(
                    req.query.networkCode || "lazada",
                    50,
                    "AFFILIATE_NETWORK_REQUIRED"
                ),
                settlementId: optionalPositiveId(
                    req.query.settlementId,
                    "INVALID_AFFILIATE_SETTLEMENT_ID"
                ),
                userId: optionalPositiveId(
                    req.query.userId,
                    "INVALID_USER_ID"
                ),
                paymentStatus: optionalEnum(
                    req.query.paymentStatus,
                    [
                        "paid",
                        "payment in progress",
                        "unpaid",
                        "other / pending"
                    ],
                    "INVALID_ORDER_PAYMENT_STATUS"
                ),
                result: optionalEnum(
                    req.query.result,
                    ["passed", "failed", "pending"],
                    "INVALID_AFFILIATE_SETTLEMENT_REVIEW_RESULT"
                ),
                reason: optionalText(
                    req.query.reason,
                    100,
                    "INVALID_SEARCH_KEYWORD"
                ),
                search: optionalText(
                    req.query.search,
                    150,
                    "INVALID_SEARCH_KEYWORD"
                )
            });

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);


router.post(
    "/settlements/:id/reject",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const result = await settlementService.rejectSettlement(
                req.params.id,
                req.body?.rejectionReason,
                req.user.id
            );

            return res.json({
                success: true,
                message: "AFFILIATE_SETTLEMENT_REJECTED",
                data: result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// GET /settlements/:id/items
router.get(
    "/settlements/:id/items",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const settlementId = positiveId(
                req.params.id,
                "INVALID_AFFILIATE_SETTLEMENT_ID"
            );

            const { page, limit } = pagination(req.query);

            const result = await settlementService.getSettlementOrderItems(
                settlementId,
                {
                    page,
                    limit,
                    status: optionalEnum(
                        req.query.status,
                        ["pending", "matched", "unmatched", "conflict"],
                        "INVALID_AFFILIATE_SETTLEMENT_ITEM_STATUS"
                    )
                }
            );

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// =====================================================
// SETTLEMENT LIST & DETAIL
// =====================================================

// GET /settlements
router.get(
    "/settlements",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const result = await settlementService.getSettlements({
                page: req.query.page,
                limit: req.query.limit,
                networkCode: req.query.networkCode || "lazada",
                status: req.query.status,
                search: req.query.search
            });

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

// GET /settlements/:id
router.get(
    "/settlements/:id",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const settlementId = positiveId(
                req.params.id,
                "INVALID_AFFILIATE_SETTLEMENT_ID"
            );

            const result = await settlementService.getSettlementDetail(
                settlementId
            );

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);

module.exports = router;
