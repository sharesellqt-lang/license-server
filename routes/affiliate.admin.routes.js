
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
        "INVALID_BULK_ORDER_IDS",
        "PAYMENT_PROOF_REFERENCE_REQUIRED",
        "PAYMENT_CONFIRMATION_NOTE_REQUIRED",
        "PAYMENT_CONFIRMATION_DATA_REQUIRED",
        "PAYMENT_REVOCATION_REASON_REQUIRED",
        "INVALID_CREDIT_BATCH_ORDER_IDS",
        "CREDIT_BATCH_DUPLICATE_ORDER",
        "INVALID_CREDIT_BATCH_ID",
        "INVALID_CREDIT_BATCH_STATUS",
        "CREDIT_BATCH_NO_ELIGIBLE_ORDERS",
        "INVALID_ORDER_REVIEW_RESULT",
        "INVALID_ORDER_REVIEW_REASON",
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
        "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_NOT_FOUND",
        "CREDIT_BATCH_NOT_FOUND",
        "CREDIT_BATCH_RUN_NOT_FOUND",
        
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
        "ORDER_PAYMENT_EVIDENCE_MISSING",
        "ORDER_PAYMENT_CONFIRMATION_AMBIGUOUS",
        "ORDER_PAYMENT_CONFIRMATION_INVALID",
        "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_AMBIGUOUS",
        "ORDER_CREDITS_RECOVERY_REQUIRED_BEFORE_REVOCATION",
        "CREDIT_BATCH_NOT_DRAFT",
        "CREDIT_BATCH_ITEM_ALREADY_PROCESSED",
        "CREDIT_BATCH_USER_MISMATCH",
        "CREDIT_BATCH_AMOUNT_CHANGED",
        "CREDIT_BATCH_ALREADY_PROCESSING",
        "CREDIT_BATCH_NOT_PROCESSABLE",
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



async function getCommissionOrderContext(orderId, options = {}) {
    const requirePaymentConfirmation =
        options.requirePaymentConfirmation !== false;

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
            o.sub_id_3,
            o.sub_id_4,
            o.click_id,
            o.attribution_status,

            c.id AS attributed_click_id,
            c.user_id AS attributed_user_id,
            c.product_id AS attributed_product_id,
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

    const normalize = value =>
        String(value ?? "").trim();

    const normalizeStatus = value =>
        normalize(value).toLowerCase();

    const normalizePeriod = value =>
        normalize(value)
            .toLowerCase()
            .replace(/[\s~\-]/g, "");

    const paymentStatus = normalizeStatus(order.payment_status);
    const validity = normalizeStatus(order.validity);
    const orderStatus = normalizeStatus(order.order_status);
    const currency = normalizeStatus(order.currency).toUpperCase();
    const networkCode = normalizeStatus(order.network_code);
    const paymentAdviceId = normalize(order.payment_advice_id);

    const orderClickCode = normalize(order.sub_id_1);
    const clickCode = normalize(order.attributed_click_code);
    const trackingSubId = normalize(
        order.attributed_tracking_sub_id
    );

    const expectedUserId = normalize(order.sub_id_3)
        .replace(/^u/i, "")
        .trim();

    const expectedProductId = normalize(order.sub_id_4)
        .replace(/^p/i, "");

    const terminalStatuses = [
        "cancelled",
        "canceled",
        "returned",
        "refunded",
        "rejected",
        "invalid"
    ];

    // =====================================================
    // 1. VERIFY ATTRIBUTION
    // =====================================================

    const clickFound = Boolean(
        order.click_id &&
        order.attributed_click_id &&
        order.attributed_user_id
    );

    const userMatched = Boolean(
        clickFound &&
        /^\d+$/.test(expectedUserId) &&
        normalize(order.attributed_user_id) === expectedUserId
    );

    const productMatched = Boolean(
        clickFound &&
        expectedProductId &&
        normalize(order.attributed_product_id) === expectedProductId
    );

    const networkMatched = Boolean(
        clickFound &&
        String(order.attributed_network_id) ===
            String(order.network_id)
    );

    const clickCodeMatched = Boolean(
        orderClickCode &&
        (
            orderClickCode === clickCode ||
            orderClickCode === trackingSubId
        )
    );

    const attributionVerified =
        clickFound &&
        userMatched &&
        productMatched &&
        networkMatched &&
        clickCodeMatched;

    if (!clickFound) {
        reasons.push("AFFILIATE_ATTRIBUTION_CLICK_REQUIRED");
    }

    if (!attributionVerified) {
        reasons.push("AFFILIATE_ATTRIBUTION_NOT_VERIFIED");
    }

    if (!networkMatched) {
        reasons.push("AFFILIATE_NETWORK_MISMATCH");
    }

    if (!clickCodeMatched) {
        reasons.push("AFFILIATE_SUB_ID_1_MISMATCH");
    }

    // =====================================================
    // 2. VALIDATE ORDER ELIGIBILITY
    // =====================================================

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

    // =====================================================
    // 3. VALIDATE ORDER CURRENCY AND GROSS REFERENCE
    // =====================================================

    if (currency !== "VND") {
        reasons.push("UNSUPPORTED_AFFILIATE_CURRENCY");
    }

    let payoutMinor = null;

    try {
        payoutMinor = parseDecimalMinor(
            order.payout,
            "INVALID_AFFILIATE_PAYOUT"
        );

        if (payoutMinor <= 0n) {
            reasons.push("INVALID_AFFILIATE_PAYOUT");
        }
    } catch {
        reasons.push("INVALID_AFFILIATE_PAYOUT");
    }

    let settlement = null;

    // =====================================================
    // 4. LOCATE EXACTLY ONE SETTLEMENT
    // =====================================================

    if (networkCode !== "lazada" || !paymentAdviceId) {
        reasons.push("AFFILIATE_ORDER_SETTLEMENT_NOT_FOUND");
    } else {
        const [settlementRows] = await db.execute(
            `SELECT
                s.id,
                s.network_id,
                s.payment_advice_id,
                s.payment_bill_period,
                s.payment_period,
                s.currency,
                s.reported_amount,
                s.final_amount,
                s.matched_amount,
                s.status,
                s.source_payment_status,
                s.invoice_status,
                s.raw_data,

                si.id AS settlement_item_id,
                si.amount AS settlement_item_amount,
                si.currency AS settlement_item_currency,
                si.reconciliation_status

             FROM affiliate_settlements s

             LEFT JOIN affiliate_settlement_items si
                ON si.settlement_id = s.id
               AND si.order_id = ?

             WHERE s.network_id = ?
               AND s.payment_advice_id = ?
               AND s.status <> 'rejected'

             ORDER BY s.id DESC, si.id DESC`,
            [
                order.id,
                order.network_id,
                paymentAdviceId
            ]
        );

        const uniqueSettlementIds = [
            ...new Set(
                settlementRows.map(row => String(row.id))
            )
        ];

        if (uniqueSettlementIds.length === 0) {
            reasons.push(
                "AFFILIATE_ORDER_SETTLEMENT_NOT_FOUND"
            );
        } else if (uniqueSettlementIds.length !== 1) {
            reasons.push(
                "AFFILIATE_ORDER_SETTLEMENT_AMBIGUOUS"
            );
        } else {
            const settlementId = uniqueSettlementIds[0];

            const settlementCandidates = settlementRows.filter(
                row =>
                    String(row.id) === settlementId &&
                    row.settlement_item_id
            );

            if (!settlementCandidates.length) {
                reasons.push(
                    "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_FOUND"
                );
            } else if (settlementCandidates.length !== 1) {
                reasons.push(
                    "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMBIGUOUS"
                );
            } else {
                const row = settlementCandidates[0];

                if (
                    normalize(row.payment_advice_id) !== paymentAdviceId
                ) {
                    reasons.push(
                        "AFFILIATE_ORDER_PAYMENT_ADVICE_MISMATCH"
                    );
                }

                const orderBillPeriod = normalizePeriod(
                    order.payment_bill_period
                );

                const settlementBillPeriod = normalizePeriod(
                    row.payment_bill_period
                );

                if (
                    orderBillPeriod &&
                    settlementBillPeriod &&
                    orderBillPeriod !== settlementBillPeriod
                ) {
                    reasons.push(
                        "AFFILIATE_ORDER_PAYMENT_BILL_PERIOD_MISMATCH"
                    );
                }

                // =====================================================
                // 5. PARSE SETTLEMENT METADATA
                // =====================================================

                let rawData = {};

                try {
                    rawData = typeof row.raw_data === "object"
                        ? row.raw_data || {}
                        : JSON.parse(row.raw_data || "{}");

                    if (
                        !rawData ||
                        typeof rawData !== "object" ||
                        Array.isArray(rawData)
                    ) {
                        throw new Error(
                            "INVALID_SETTLEMENT_METADATA"
                        );
                    }
                } catch {
                    reasons.push(
                        "AFFILIATE_SETTLEMENT_METADATA_INVALID"
                    );
                    rawData = {};
                }

                if (
                    normalizeStatus(row.currency).toUpperCase() !== "VND"
                ) {
                    reasons.push(
                        "AFFILIATE_ORDER_SETTLEMENT_CURRENCY_INVALID"
                    );
                }

                if (
                    normalizeStatus(row.source_payment_status) !== "paid"
                ) {
                    reasons.push(
                        "AFFILIATE_SETTLEMENT_PAYMENT_NOT_PAID"
                    );
                }

                // Không bắt buộc Settlement.status = confirmed.
                // Từng Order được xác nhận độc lập.

                if (
                    normalizeStatus(row.reconciliation_status) !== "matched"
                ) {
                    reasons.push(
                        "AFFILIATE_ORDER_SETTLEMENT_ITEM_NOT_MATCHED"
                    );
                }

                if (
                    normalizeStatus(row.settlement_item_currency)
                        .toUpperCase() !== "VND"
                ) {
                    reasons.push(
                        "AFFILIATE_ORDER_SETTLEMENT_ITEM_CURRENCY_INVALID"
                    );
                }

                // =====================================================
                // 6. VALIDATE ALLOCATED NET AMOUNT
                // =====================================================

                let itemAmountMinor = null;
                let adviceNetMinor = null;

                try {
                    itemAmountMinor = parseDecimalMinor(
                        row.settlement_item_amount,
                        "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID"
                    );

                    if (itemAmountMinor <= 0n) {
                        reasons.push(
                            "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID"
                        );
                    }
                } catch {
                    reasons.push(
                        "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID"
                    );
                }

                try {
                    adviceNetMinor = parseDecimalMinor(
                        row.final_amount,
                        "INVALID_PAYMENT_ADVICE_AMOUNT"
                    );

                    if (adviceNetMinor <= 0n) {
                        reasons.push(
                            "INVALID_PAYMENT_ADVICE_AMOUNT"
                        );
                    }
                } catch {
                    reasons.push(
                        "INVALID_PAYMENT_ADVICE_AMOUNT"
                    );
                }

                // Gross Order chỉ là số liệu tham chiếu.
                // Không so sánh Gross với Net Settlement Item.

                if (
                    payoutMinor === null ||
                    payoutMinor <= 0n
                ) {
                    reasons.push("INVALID_AFFILIATE_PAYOUT");
                }

                // =====================================================
                // 7. VERIFY COMPLETE NET ALLOCATION
                // =====================================================

                try {
                    const [allocationRows] = await db.execute(
                        `SELECT
                            COUNT(*) AS total_items,
                            SUM(
                                CASE
                                    WHEN reconciliation_status = 'matched'
                                    THEN 1
                                    ELSE 0
                                END
                            ) AS matched_items,
                            COALESCE(SUM(amount), 0) AS total_allocated

                         FROM affiliate_settlement_items
                         WHERE settlement_id = ?`,
                        [row.id]
                    );

                    const allocation = allocationRows[0];

                    const totalItems = Number(
                        allocation?.total_items || 0
                    );

                    const matchedItems = Number(
                        allocation?.matched_items || 0
                    );

                    const totalAllocatedMinor = parseDecimalMinor(
                        allocation?.total_allocated,
                        "INVALID_SETTLEMENT_ALLOCATION_AMOUNT"
                    );

                    if (
                        totalItems <= 0 ||
                        matchedItems !== totalItems ||
                        adviceNetMinor === null ||
                        totalAllocatedMinor !== adviceNetMinor
                    ) {
                        reasons.push(
                            "AFFILIATE_SETTLEMENT_NET_ALLOCATION_MISMATCH"
                        );
                    }
                } catch {
                    reasons.push(
                        "AFFILIATE_SETTLEMENT_NET_ALLOCATION_INVALID"
                    );
                }

                // =====================================================
                // 8. VALIDATE EXACT BILL / ADVICE IMPORT PAIR
                // =====================================================

                const billImportId = rawData.paymentBillImportId;
                const adviceImportId = rawData.paymentAdviceImportId;

                const reportMetadataValid = Boolean(
                    rawData.reconciliationType === "report_level" &&
                    rawData.reportPairMatched === true &&
                    billImportId &&
                    adviceImportId &&
                    String(billImportId) !== String(adviceImportId) &&
                    Number.isSafeInteger(Number(rawData.paymentBillRows)) &&
                    Number(rawData.paymentBillRows) > 0 &&
                    Number(rawData.paymentAdviceRows) === 1
                );

                if (!reportMetadataValid) {
                    reasons.push(
                        "AFFILIATE_SETTLEMENT_REPORT_PAIR_NOT_MATCHED"
                    );
                } else {
                    const [reportRows] = await db.execute(
                        `SELECT
                            i.id AS import_id,
                            i.network_id,
                            i.status AS import_status,

                            r.id,
                            r.report_type,
                            r.payment_advice_id,
                            r.currency,
                            r.approved_commission,
                            r.payment_bill_period,
                            r.payment_status,
                            r.final_amount,
                            r.payment_period,
                            r.reconciliation_status

                         FROM affiliate_settlement_import_rows r

                         JOIN affiliate_settlement_imports i
                            ON i.id = r.import_id

                         WHERE i.network_id = ?
                           AND i.status IN ('success', 'partial')
                           AND (
                                (
                                    r.import_id = ?
                                    AND r.report_type = 'payment_bill'
                                )
                                OR
                                (
                                    r.import_id = ?
                                    AND r.report_type = 'payment_advice'
                                )
                           )
                           AND r.payment_advice_id = ?

                         ORDER BY r.report_type, r.id`,
                        [
                            order.network_id,
                            billImportId,
                            adviceImportId,
                            paymentAdviceId
                        ]
                    );

                    const billRows = reportRows.filter(
                        item =>
                            String(item.import_id) ===
                                String(billImportId) &&
                            item.report_type === "payment_bill"
                    );

                    const adviceRows = reportRows.filter(
                        item =>
                            String(item.import_id) ===
                                String(adviceImportId) &&
                            item.report_type === "payment_advice"
                    );

                    const billMatched = Boolean(
                        billRows.length ===
                            Number(rawData.paymentBillRows) &&
                        billRows.length > 0 &&
                        billRows.every(
                            item =>
                                normalizeStatus(
                                    item.reconciliation_status
                                ) === "matched"
                        )
                    );

                    const adviceMatched = Boolean(
                        adviceRows.length === 1 &&
                        normalizeStatus(
                            adviceRows[0].reconciliation_status
                        ) === "matched"
                    );

                    if (!billMatched || !adviceMatched) {
                        reasons.push(
                            "AFFILIATE_SETTLEMENT_REPORT_PAIR_NOT_MATCHED"
                        );
                    } else {
                        // =====================================================
                        // 9. VALIDATE BILL GROSS AND ADVICE NET INDEPENDENTLY
                        // =====================================================

                        try {
                            const billAmountMinor = billRows.reduce(
                                (sum, item) =>
                                    sum + parseDecimalMinor(
                                        item.approved_commission,
                                        "INVALID_PAYMENT_BILL_AMOUNT"
                                    ),
                                0n
                            );

                            const adviceAmountMinor = parseDecimalMinor(
                                adviceRows[0].final_amount,
                                "INVALID_PAYMENT_ADVICE_AMOUNT"
                            );

                            const metadataBillAmountMinor =
                                parseDecimalMinor(
                                    rawData.billAmount,
                                    "INVALID_PAYMENT_BILL_METADATA_AMOUNT"
                                );

                            const metadataAdviceAmountMinor =
                                parseDecimalMinor(
                                    rawData.adviceFinalAmount,
                                    "INVALID_PAYMENT_ADVICE_METADATA_AMOUNT"
                                );

                            if (
                                billAmountMinor <= 0n ||
                                adviceAmountMinor <= 0n ||
                                metadataBillAmountMinor <= 0n ||
                                metadataAdviceAmountMinor <= 0n
                            ) {
                                throw new Error(
                                    "INVALID_SETTLEMENT_REPORT_AMOUNT"
                                );
                            }

                            // Bill Gross = Bill metadata.
                            if (
                                billAmountMinor !==
                                metadataBillAmountMinor
                            ) {
                                reasons.push(
                                    "AFFILIATE_PAYMENT_BILL_AMOUNT_MISMATCH"
                                );
                            }

                            // Advice Net = Advice metadata.
                            if (
                                adviceAmountMinor !==
                                metadataAdviceAmountMinor
                            ) {
                                reasons.push(
                                    "AFFILIATE_PAYMENT_ADVICE_AMOUNT_MISMATCH"
                                );
                            }

                            // Settlement Final Amount = Advice Net.
                            if (
                                adviceNetMinor !== null &&
                                adviceAmountMinor !== adviceNetMinor
                            ) {
                                reasons.push(
                                    "AFFILIATE_SETTLEMENT_REPORT_AMOUNT_MISMATCH"
                                );
                            }

                            // Không so sánh Bill Gross với Advice Net.
                        } catch {
                            reasons.push(
                                "AFFILIATE_SETTLEMENT_REPORT_AMOUNT_INVALID"
                            );
                        }

                        // =====================================================
                        // 10. VALIDATE REPORT PERIOD
                        // =====================================================

                        const advicePeriod = normalizePeriod(
                            adviceRows[0].payment_period
                        );

                        const billPeriodsValid = billRows.every(
                            item => {
                                const billPeriod = normalizePeriod(
                                    item.payment_bill_period
                                );

                                return Boolean(
                                    billPeriod &&
                                    advicePeriod &&
                                    billPeriod === advicePeriod
                                );
                            }
                        );

                        if (!billPeriodsValid) {
                            reasons.push(
                                "AFFILIATE_SETTLEMENT_REPORT_PERIOD_MISMATCH"
                            );
                        }

                        // =====================================================
                        // 11. VALIDATE REPORT CURRENCY AND PAYMENT STATUS
                        // =====================================================

                        const billCurrencyValid = billRows.every(
                            item =>
                                normalizeStatus(item.currency)
                                    .toUpperCase() === "VND"
                        );

                        const adviceCurrency = normalizeStatus(
                            adviceRows[0].currency
                        ).toUpperCase();

                        // Advice Currency được phép NULL/rỗng.
                        // Nếu có giá trị thì phải là VND.
                        const adviceCurrencyValid =
                            !adviceCurrency ||
                            adviceCurrency === "VND";

                        const billPaid = billRows.every(
                            item =>
                                normalizeStatus(item.payment_status) ===
                                "paid"
                        );

                        const advicePaid =
                            normalizeStatus(
                                adviceRows[0].payment_status
                            ) === "paid";

                        if (
                            !billCurrencyValid ||
                            !adviceCurrencyValid ||
                            !billPaid ||
                            !advicePaid
                        ) {
                            reasons.push(
                                "AFFILIATE_SETTLEMENT_REPORT_STATUS_INVALID"
                            );
                        }
                    }
                }

                // =====================================================
                // 12. VALIDATE PAYMENT CONFIRMATION
                // =====================================================

                settlement = {
                    id: row.id,
                    paymentAdviceId: row.payment_advice_id,
                    currency: row.currency,
                    billGrossAmount: row.reported_amount,
                    adviceNetAmount: row.final_amount,
                    allocatedNetAmount: row.settlement_item_amount,
                    paymentStatus: row.source_payment_status,
                    status: row.status,
                    settlementItemId: row.settlement_item_id,
                    actualPaymentConfirmed: false
                };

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
                       AND status = 'confirmed'
                     ORDER BY id DESC
                     LIMIT 2`,
                    [order.id]
                );

                if (!confirmationRows.length) {
                    if (requirePaymentConfirmation) {
                        reasons.push(
                            "ORDER_PAYMENT_EVIDENCE_MISSING"
                        );
                    }
                } else if (confirmationRows.length !== 1) {
                    reasons.push(
                        "ORDER_PAYMENT_CONFIRMATION_AMBIGUOUS"
                    );
                } else {
                    const confirmation = confirmationRows[0];

                    const validConfirmation = Boolean(
                        String(confirmation.order_id) ===
                            String(order.id) &&
                        String(confirmation.settlement_id) ===
                            String(row.id) &&
                        normalizeStatus(confirmation.payment_status) ===
                            "paid" &&
                        confirmation.confirmed_by &&
                        confirmation.confirmed_at
                    );

                    if (!validConfirmation) {
                        reasons.push(
                            "ORDER_PAYMENT_CONFIRMATION_INVALID"
                        );
                    } else {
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
    }

    return {
        order,
        settlement,
        eligibility: {
            eligible: reasons.length === 0,
            reasons: [...new Set(reasons)]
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
                {},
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

// =====================================================
// ORDER PAYMENT CONFIRMATION - BULK / REVOKE / EXPORT
// =====================================================

// POST /settlements/orders/bulk-confirm
// Body:
// {
//   "orderIds": [1001, 1002],
//   "proofReference": "BANK-TRANSFER-001",
//   "confirmationNote": "Đã kiểm tra giao dịch ngân hàng"
// }
//
// Mỗi Order được xác nhận độc lập.
// Một Order lỗi không làm hủy các Order đã xác nhận thành công.


router.post(
    "/settlements/orders/bulk-confirm",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const body = req.body || {};

            if (
                !Array.isArray(body.orderIds) ||
                !body.orderIds.length ||
                body.orderIds.length > 500
            ) {
                throw new Error("INVALID_BULK_ORDER_IDS");
            }

            const orderIds = [
                ...new Set(
                    body.orderIds.map(id =>
                        positiveId(
                            id,
                            "INVALID_AFFILIATE_ORDER_ID"
                        )
                    )
                )
            ];

            const results = [];

            for (const orderId of orderIds) {
                try {
                    // Kiểm tra toàn bộ điều kiện báo cáo và Order,
                    // nhưng chưa yêu cầu xác nhận thanh toán.
                    const { eligibility } =
                        await getCommissionOrderContext(orderId, {
                            requirePaymentConfirmation: false
                        });

                    if (!eligibility.eligible) {
                        results.push({
                            orderId,
                            status: "failed",
                            errorCode:
                                "ORDER_NOT_ELIGIBLE_FOR_PAYMENT_CONFIRMATION",
                            reasons: eligibility.reasons
                        });

                        continue;
                    }

                    // Service tự tạo thông tin tham chiếu báo cáo.
                    const result =
                        await settlementService.confirmOrderPayment(
                            orderId,
                            {},
                            req.user.id
                        );

                    results.push({
                        orderId,
                        status: "confirmed",
                        data: result
                    });
                } catch (error) {
                    results.push({
                        orderId,
                        status: "failed",
                        errorCode: error.message ||
                            "ORDER_PAYMENT_CONFIRMATION_FAILED"
                    });
                }
            }

            const successCount = results.filter(
                item => item.status === "confirmed"
            ).length;

            const failedCount =
                results.length - successCount;

            return res.json({
                success: true,
                summary: {
                    totalOrders: orderIds.length,
                    confirmedOrders: successCount,
                    failedOrders: failedCount
                },
                results
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);


// POST /settlements/orders/:orderId/payment-confirmation/revoke
// Body: { "reason": "Xác nhận nhầm giao dịch" }
//
// Giữ lại lịch sử, không xóa bản ghi xác nhận.


// =====================================================
// ORDER PAYMENT CONFIRMATION - REVOKE / BULK REVOKE
// =====================================================

// Thu hồi một xác nhận thanh toán.
// Không xóa lịch sử.
// Không cho thu hồi nếu Order đã phát sinh Reward Ledger transaction.

async function revokeOrderPaymentConfirmation(
    orderId,
    reason,
    actorId
) {
    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        // 1. Khóa Order.
        const [orderRows] = await conn.execute(
            `SELECT id
             FROM affiliate_orders
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [orderId]
        );

        if (!orderRows.length) {
            throw new Error("AFFILIATE_ORDER_NOT_FOUND");
        }

        // 2. Khóa xác nhận đang có hiệu lực.
        const [confirmationRows] = await conn.execute(
            `SELECT
                id,
                order_id,
                settlement_id,
                status
             FROM affiliate_order_payment_confirmations
             WHERE order_id = ?
               AND status = 'confirmed'
             ORDER BY id DESC
             LIMIT 2
             FOR UPDATE`,
            [orderId]
        );

        if (!confirmationRows.length) {
            throw new Error(
                "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_NOT_FOUND"
            );
        }

        if (confirmationRows.length !== 1) {
            throw new Error(
                "AFFILIATE_ORDER_PAYMENT_CONFIRMATION_AMBIGUOUS"
            );
        }

        const confirmation = confirmationRows[0];

        // 3. Chặn thu hồi nếu Commission đã liên kết
        // với giao dịch Reward Ledger.
        const [commissionRows] = await conn.execute(
            `SELECT
                c.id,
                c.reward_transaction_id,
                rt.id AS actual_reward_transaction_id
             FROM affiliate_commissions c
             LEFT JOIN reward_transactions rt
                ON rt.id = c.reward_transaction_id
             WHERE c.order_id = ?
               AND (
                    c.reward_transaction_id IS NOT NULL
                    OR rt.id IS NOT NULL
               )
             LIMIT 1
             FOR UPDATE`,
            [orderId]
        );

        if (commissionRows.length) {
            throw new Error(
                "ORDER_CREDITS_RECOVERY_REQUIRED_BEFORE_REVOCATION"
            );
        }

        // 4. Thu hồi nhưng không xóa lịch sử.
        const [updateResult] = await conn.execute(
            `UPDATE affiliate_order_payment_confirmations
             SET status = 'revoked',
                 revoked_by = ?,
                 revoked_at = NOW(),
                 revocation_reason = ?,
                 updated_at = NOW()
             WHERE id = ?
               AND order_id = ?
               AND status = 'confirmed'`,
            [
                actorId,
                reason,
                confirmation.id,
                orderId
            ]
        );

        if (updateResult.affectedRows !== 1) {
            throw new Error(
                "ORDER_PAYMENT_CONFIRMATION_REVOCATION_FAILED"
            );
        }

        await conn.commit();

        return {
            orderId: String(orderId),
            confirmationId: String(confirmation.id),
            settlementId: String(confirmation.settlement_id),
            status: "revoked",
            revokedBy: actorId,
            reason
        };

    } catch (error) {
        try {
            await conn.rollback();
        } catch (_) {}

        throw error;

    } finally {
        conn.release();
    }
}


// -----------------------------------------------------
// POST /settlements/orders/:orderId/payment-confirmation/revoke
// Body: { reason: "..." }
// -----------------------------------------------------

router.post(
    "/settlements/orders/:orderId/payment-confirmation/revoke",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const orderId = positiveId(
                req.params.orderId,
                "INVALID_AFFILIATE_ORDER_ID"
            );

            const reason = optionalText(
                req.body?.reason,
                500,
                "PAYMENT_REVOCATION_REASON_REQUIRED"
            );

            if (!reason) {
                throw new Error(
                    "PAYMENT_REVOCATION_REASON_REQUIRED"
                );
            }

            const result =
                await revokeOrderPaymentConfirmation(
                    orderId,
                    reason,
                    req.user.id
                );

            return res.json({
                success: true,
                message: "ORDER_PAYMENT_CONFIRMATION_REVOKED",
                data: result
            });

        } catch (error) {
            return sendError(res, error);
        }
    }
);


// -----------------------------------------------------
// POST /settlements/orders/bulk-revoke
//
// Body:
// {
//   "orderIds": [1001, 1002],
//   "reason": "Xác nhận nhầm giao dịch"
// }
//
// Mỗi Order có transaction riêng.
// Một Order thất bại không ảnh hưởng Order khác.
// -----------------------------------------------------

router.post(
    "/settlements/orders/bulk-revoke",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const body = req.body || {};

            if (
                !Array.isArray(body.orderIds) ||
                !body.orderIds.length ||
                body.orderIds.length > 500
            ) {
                throw new Error("INVALID_BULK_ORDER_IDS");
            }

            const reason = optionalText(
                body.reason,
                500,
                "PAYMENT_REVOCATION_REASON_REQUIRED"
            );

            if (!reason) {
                throw new Error(
                    "PAYMENT_REVOCATION_REASON_REQUIRED"
                );
            }

            const orderIds = [
                ...new Set(
                    body.orderIds.map(id =>
                        positiveId(
                            id,
                            "INVALID_AFFILIATE_ORDER_ID"
                        )
                    )
                )
            ];

            const results = [];

            for (const orderId of orderIds) {
                try {
                    const result =
                        await revokeOrderPaymentConfirmation(
                            orderId,
                            reason,
                            req.user.id
                        );

                    results.push({
                        orderId,
                        status: "revoked",
                        data: result
                    });

                } catch (error) {
                    results.push({
                        orderId,
                        status: "failed",
                        errorCode: String(
                            error.message ||
                            "ORDER_PAYMENT_CONFIRMATION_REVOCATION_FAILED"
                        ).slice(0, 100)
                    });
                }
            }

            const revokedCount = results.filter(
                item => item.status === "revoked"
            ).length;

            const failedCount =
                results.length - revokedCount;

            return res.json({
                success: true,
                message: "BULK_PAYMENT_CONFIRMATION_REVOCATION_FINISHED",
                summary: {
                    totalOrders: orderIds.length,
                    revokedOrders: revokedCount,
                    failedOrders: failedCount
                },
                results
            });

        } catch (error) {
            return sendError(res, error);
        }
    }
);



// GET /settlements/orders/review/export
// Xuất toàn bộ Order Payment Review thành file Excel XLSX.

router.get(
    "/settlements/orders/review/export",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const XLSX = require("xlsx");

            const options = {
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

                search: optionalText(
                    req.query.search,
                    150,
                    "INVALID_SEARCH_KEYWORD"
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
                )
            };

            // Lấy toàn bộ dữ liệu theo bộ lọc, không giới hạn trang.
            const allItems = [];
            let page = 1;
            let total = 0;

            do {
                const result =
                    await settlementService.getOrderPaymentReview({
                        ...options,
                        page,
                        limit: 100
                    });

                const items = Array.isArray(result.items)
                    ? result.items
                    : [];

                total = Number(result.total) || 0;

                if (!items.length) {
                    break;
                }

                allItems.push(...items);
                page++;

            } while (allItems.length < total);

            // Giới hạn an toàn để tránh tạo file quá lớn.
            if (allItems.length > 100000) {
                throw new Error(
                    "AFFILIATE_REVIEW_EXPORT_TOO_MANY_ROWS"
                );
            }

            const calculateGrossNetDifference = (gross, net) => {
                const toMinorUnits = value => {
                    const normalized = String(value ?? "0")
                        .replace(/,/g, "")
                        .trim();

                    const match = normalized.match(
                        /^(-?)(\d+)(?:\.(\d{1,2}))?$/
                    );

                    if (!match) {
                        throw new Error("INVALID_ADJUSTMENT_AMOUNT");
                    }

                    const sign = match[1] === "-" ? -1n : 1n;
                    const whole = BigInt(match[2]);
                    const fraction = BigInt(
                        (match[3] || "").padEnd(2, "0")
                    );

                    return sign * (whole * 100n + fraction);
                };

                const difference =
                    toMinorUnits(gross) - toMinorUnits(net);

                const sign = difference < 0n ? "-" : "";
                const absolute =
                    difference < 0n ? -difference : difference;

                return (
                    sign +
                    (absolute / 100n).toString() +
                    "." +
                    String(absolute % 100n).padStart(2, "0")
                );
            };
            const columns = [
                ["orderId", "Order ID"],
                ["networkCode", "Network"],
                ["userId", "User ID"],

                ["clickCode", "Click Code"],
                ["clickMatched", "Click Matched"],
                ["userMatched", "User Matched"],
                ["productMatched", "Product Matched"],
                ["attributionStatus", "Attribution"],

                ["externalCheckoutId", "Checkout ID"],
                ["externalSubOrderId", "SubOrder ID"],
                ["productName", "Product"],

                ["paymentAdviceId", "Payment Advice ID"],
                ["paymentStatus", "Conversion Payment Status"],

                ["payout", "Payout Gross"],
                ["grossNetDifference", "Gross - Net Difference"],
                ["allocatedNetAmount", "Credits Net"],
                ["adviceFinalAmount", "Payment Advice Final Amount"],
                ["currency", "Currency"],

                ["orderValidity", "Order Validity"],

                ["settlementId", "Settlement ID"],
                ["settlementItemId", "Settlement Item ID"],
                ["settlementStatus", "Settlement Status"],

                ["result", "Review Result"],
                ["reasons", "Review Reasons"],

                ["confirmationId", "Payment Confirmation ID"],
                ["proofReference", "Proof Reference"],
                ["confirmationNote", "Confirmation Note"],
                ["confirmedBy", "Confirmed By"],
                ["confirmedAt", "Confirmed At"]
            ];

            const safeCell = value => {
                if (
                    value === null ||
                    value === undefined
                ) {
                    return "";
                }

                let text = Array.isArray(value)
                    ? value.join("; ")
                    : String(value);

                // Phòng chống Excel Formula Injection.
                if (/^[=+\-@]/.test(text)) {
                    text = "'" + text;
                }

                return text;
            };

            const rows = allItems.map(item => {
                const confirmation =
                    item.paymentConfirmation || {};

                const row = {
                    ...item,

                    grossNetDifference: calculateGrossNetDifference(
                            item.payout,
                            item.adviceFinalAmount
                        ),

                    clickMatched: item.clickMatched
                        ? "Yes"
                        : "No",

                    userMatched: item.userMatched
                        ? "Yes"
                        : "No",

                    productMatched: item.productMatched
                        ? "Yes"
                        : "No",

                    reasons: item.reasons,

                    confirmationId: confirmation.id || "",
                    proofReference:
                        confirmation.proofReference || "",
                    confirmationNote:
                        confirmation.confirmationNote || "",
                    confirmedBy:
                        confirmation.confirmedBy || "",
                    confirmedAt:
                        confirmation.confirmedAt || ""
                };

                return columns.map(([key]) =>
                    safeCell(row[key])
                );
            });

            const worksheet = XLSX.utils.aoa_to_sheet([
                columns.map(column => column[1]),
                ...rows
            ]);

            // Độ rộng cột.
            worksheet["!cols"] = [
                { wch: 14 },
                { wch: 14 },
                { wch: 12 },
                { wch: 22 },
                { wch: 15 },
                { wch: 15 },
                { wch: 15 },
                { wch: 16 },
                { wch: 24 },
                { wch: 24 },
                { wch: 35 },
                { wch: 24 },
                { wch: 24 },
                { wch: 18 },
                { wch: 22 },
                { wch: 18 },
                { wch: 25 },
                { wch: 12 },
                { wch: 15 },
                { wch: 18 },
                { wch: 20 },
                { wch: 16 },
                { wch: 45 },
                { wch: 22 },
                { wch: 35 },
                { wch: 40 },
                { wch: 15 },
                { wch: 22 }
            ];

            // Bật bộ lọc Excel trên toàn bộ bảng.
            if (rows.length) {
                worksheet["!autofilter"] = {
                    ref: XLSX.utils.encode_range({
                        s: { r: 0, c: 0 },
                        e: {
                            r: rows.length,
                            c: columns.length - 1
                        }
                    })
                };
            }

            const workbook = XLSX.utils.book_new();

            XLSX.utils.book_append_sheet(
                workbook,
                worksheet,
                "Order Payment Review"
            );

            workbook.Props = {
                Title: "Affiliate Order Payment Review",
                Subject: "Order Payment Reconciliation",
                Author: "Sharesell",
                CreatedDate: new Date()
            };

            const buffer = XLSX.write(workbook, {
                bookType: "xlsx",
                type: "buffer",
                compression: true
            });

            res.setHeader(
                "Content-Type",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            );

            res.setHeader(
                "Content-Disposition",
                'attachment; filename="affiliate-order-payment-review.xlsx"'
            );

            res.setHeader(
                "Content-Length",
                buffer.length
            );

            return res.send(buffer);

        } catch (error) {
            return sendError(res, error);
        }
    }
);


// =====================================================
// AFFILIATE CREDITS BATCH
// =====================================================

function creditsToMinor(value) {
    const text = String(value ?? "").trim();

    if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
        throw new Error("INVALID_AFFILIATE_PAYOUT");
    }

    const [whole, fraction = ""] = text.split(".");
    return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}

function creditsFromMinor(value) {
    const amount = BigInt(value);
    const whole = amount / 100n;
    const fraction = (amount % 100n).toString().padStart(2, "0");
    return `${whole}.${fraction}`;
}

function makeCreditBatchCode() {
    return `AFF-${Date.now()}-${require("crypto")
        .randomBytes(4)
        .toString("hex")
        .toUpperCase()}`;
}

function normalizeBatchOrderIds(value) {
    if (!Array.isArray(value) || !value.length || value.length > 500) {
        throw new Error("INVALID_CREDIT_BATCH_ORDER_IDS");
    }

    const ids = value.map(id =>
        positiveId(id, "INVALID_AFFILIATE_ORDER_ID")
    );

    if (new Set(ids).size !== ids.length) {
        throw new Error("CREDIT_BATCH_DUPLICATE_ORDER");
    }

    return ids;
}


async function buildCreditBatchPreview(orderIds) {
    const results = [];
    const eligibleOrders = [];
    let totalMinor = 0n;

    for (const orderId of orderIds) {
        try {
            const context = await getCommissionOrderContext(orderId);

            if (!context.eligibility.eligible) {
                results.push({
                    orderId,
                    eligible: false,
                    reasons: context.eligibility.reasons
                });
                continue;
            }

            const [existingCommissionRows] = await db.execute(
                `SELECT id, reward_transaction_id
                 FROM affiliate_commissions
                 WHERE order_id = ?
                   AND status = 'confirmed'
                   AND reward_transaction_id IS NOT NULL
                 ORDER BY id DESC LIMIT 1`,
                [orderId]
            );

            if (existingCommissionRows.length) {
                results.push({
                    orderId,
                    eligible: false,
                    reasons: ["AFFILIATE_ORDER_COMMISSION_ALREADY_ISSUED"],
                    commissionId: existingCommissionRows[0].id,
                    rewardTransactionId:
                        existingCommissionRows[0].reward_transaction_id
                });
                continue;
            }

            const order = context.order;
            const settlement = context.settlement;

            if (
                !settlement ||
                !settlement.settlementItemId ||
                settlement.actualPaymentConfirmed !== true
            ) {
                results.push({
                    orderId,
                    eligible: false,
                    reasons: ["AFFILIATE_ORDER_SETTLEMENT_NOT_CONFIRMED"]
                });
                continue;
            }

            // Credits phải lấy từ Net allocation của Settlement Item.
            // Không sử dụng order.payout vì đây là Gross tham chiếu.
            const amountMinor = creditsToMinor(
                settlement.allocatedNetAmount
            );

            if (amountMinor <= 0n) {
                results.push({
                    orderId,
                    eligible: false,
                    reasons: [
                        "AFFILIATE_ORDER_SETTLEMENT_ITEM_AMOUNT_INVALID"
                    ]
                });
                continue;
            }

            const item = {
                orderId: String(order.id),
                userId: Number(order.attributed_user_id),
                networkCode: order.network_code,
                productName: order.product_name,
                paymentAdviceId: settlement.paymentAdviceId,
                settlementId: String(settlement.id),
                settlementItemId: String(settlement.settlementItemId),
                creditsAmount: creditsFromMinor(amountMinor)
            };

            eligibleOrders.push(item);
            totalMinor += amountMinor;

            results.push({
                ...item,
                eligible: true,
                reasons: []
            });
        } catch (error) {
            results.push({
                orderId,
                eligible: false,
                reasons: [
                    error.message || "CREDIT_BATCH_PREVIEW_FAILED"
                ]
            });
        }
    }

    const userIds = new Set(
        eligibleOrders.map(item => String(item.userId))
    );

    return {
        summary: {
            totalOrders: orderIds.length,
            eligibleOrders: eligibleOrders.length,
            rejectedOrders: orderIds.length - eligibleOrders.length,
            totalUsers: userIds.size,
            totalCredits: creditsFromMinor(totalMinor)
        },
        eligibleOrders,
        results
    };
}


// POST /credits/batches/preview
// Body: { orderIds: [1001, 1002] }

router.post(
    "/credits/batches/preview",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        try {
            const orderIds = normalizeBatchOrderIds(
                req.body?.orderIds
            );

            const preview = await buildCreditBatchPreview(orderIds);

            return res.json({
                success: true,
                ...preview
            });
        } catch (error) {
            return sendError(res, error);
        }
    }
);


// POST /credits/batches
// Tạo batch từ các Order đã được xác nhận thực nhận.
// Không cộng Credits tại bước này.

router.post(
    "/credits/batches",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        const conn = await db.getConnection();

        try {
            const orderIds = normalizeBatchOrderIds(
                req.body?.orderIds
            );

            const preview = await buildCreditBatchPreview(orderIds);

            if (!preview.eligibleOrders.length) {
                throw new Error("CREDIT_BATCH_NO_ELIGIBLE_ORDERS");
            }

            await conn.beginTransaction();

            const batchCode = makeCreditBatchCode();

            const [batchResult] = await conn.execute(
                `INSERT INTO affiliate_credit_batches (
                    batch_code,
                    status,
                    total_users,
                    total_orders,
                    total_credits,
                    success_orders,
                    failed_orders,
                    skipped_orders,
                    processed_credits,
                    created_by,
                    metadata
                ) VALUES (
                    ?, 'draft', ?, ?, ?, 0, 0, ?, 0, ?, ?
                )`,
                [
                    batchCode,
                    preview.summary.totalUsers,
                    preview.eligibleOrders.length,
                    preview.summary.totalCredits,
                    0,
                    req.user.id,
                    JSON.stringify({
                        requestedOrderIds: orderIds,
                        rejectedOrders: preview.results.filter(
                            item => !item.eligible
                        )
                    })
                ]
            );

            const batchId = batchResult.insertId;

            for (const item of preview.eligibleOrders) {
                await conn.execute(
                    `INSERT INTO affiliate_credit_batch_items (
                        batch_id,
                        order_id,
                        user_id,
                        credits_amount,
                        status,
                        metadata
                    ) VALUES (?, ?, ?, ?, 'pending', ?)`,
                    [
                        batchId,
                        item.orderId,
                        item.userId,
                        item.creditsAmount,
                       JSON.stringify({
                            networkCode: item.networkCode,
                            productName: item.productName,
                            paymentAdviceId: item.paymentAdviceId,
                            settlementId: item.settlementId,
                            settlementItemId: item.settlementItemId,
                            creditsSource: "settlement_item_net"
                        })
                    ]
                );
            }

            await conn.commit();

            return res.status(201).json({
                success: true,
                message: "CREDIT_BATCH_CREATED",
                batch: {
                    id: String(batchId),
                    batchCode,
                    status: "draft",
                    ...preview.summary
                },
                rejectedOrders: preview.results.filter(
                    item => !item.eligible
                )
            });
        } catch (error) {
            await conn.rollback();
            return sendError(res, error);
        } finally {
            conn.release();
        }
    }
);


// POST /credits/batches/:id/process
// Xử lý từng Order độc lập qua Commission Service.
// Không ghi Credits trực tiếp ở route này.


router.post(
    "/credits/batches/:id/process",
    requireContributorPermission("affiliate.manage"),
    async (req, res) => {
        const conn = await db.getConnection();

        let batchId = null;
        let runId = null;
        let lockName = null;
        let lockAcquired = false;
        let transactionOpen = false;

        try {
            batchId = positiveId(
                req.params.id,
                "INVALID_CREDIT_BATCH_ID"
            );

            lockName = `affiliate_credit_batch:${batchId}`;

            // -------------------------------------------------
            // 1. KHÓA ĐỘC QUYỀN BATCH
            // -------------------------------------------------

            const [lockRows] = await conn.execute(
                `SELECT GET_LOCK(?, 0) AS acquired`,
                [lockName]
            );

            lockAcquired = Number(lockRows[0]?.acquired) === 1;

            if (!lockAcquired) {
                throw new Error("CREDIT_BATCH_ALREADY_PROCESSING");
            }

            await conn.beginTransaction();
            transactionOpen = true;

            const [batchRows] = await conn.execute(
                `SELECT *
                 FROM affiliate_credit_batches
                 WHERE id = ?
                 LIMIT 1
                 FOR UPDATE`,
                [batchId]
            );

            if (!batchRows.length) {
                throw new Error("CREDIT_BATCH_NOT_FOUND");
            }

            const batch = batchRows[0];

            const retryableBatchStatuses = [
                "failed",
                "completed_with_errors"
            ];

            if (
                !["draft", "processing", ...retryableBatchStatuses]
                    .includes(batch.status)
            ) {
                throw new Error("CREDIT_BATCH_NOT_PROCESSABLE");
            }

            // Batch đã kết thúc chỉ được chạy lại khi còn Item thất bại.
            if (retryableBatchStatuses.includes(batch.status)) {
                const [retryRows] = await conn.execute(
                    `SELECT COUNT(*) AS retryable_count
                    FROM affiliate_credit_batch_items
                    WHERE batch_id = ?
                    AND status = 'failed'`,
                    [batchId]
                );

                if (Number(retryRows[0]?.retryable_count || 0) <= 0) {
                    throw new Error("CREDIT_BATCH_NOT_PROCESSABLE");
                }
            }

            // -------------------------------------------------
            // 2. TÌM RUN ĐANG DỞ HOẶC TẠO RUN MỚI
            // -------------------------------------------------

            const [activeRunRows] = await conn.execute(
                `SELECT *
                 FROM affiliate_credit_batch_runs
                 WHERE batch_id = ?
                   AND status = 'processing'
                 ORDER BY run_no DESC
                 LIMIT 1
                 FOR UPDATE`,
                [batchId]
            );

            let run = activeRunRows[0] || null;

            if (run) {
                // Tiếp tục đúng Run cũ.
                runId = String(run.id);

            } else {
                const [numberRows] = await conn.execute(
                    `SELECT COALESCE(MAX(run_no), 0) + 1 AS next_run_no
                     FROM affiliate_credit_batch_runs
                     WHERE batch_id = ?`,
                    [batchId]
                );

                const nextRunNo = Number(
                    numberRows[0]?.next_run_no || 1
                );

                const [insertRun] = await conn.execute(
                    `INSERT INTO affiliate_credit_batch_runs (
                        batch_id,
                        run_no,
                        status,
                        triggered_by,
                        total_orders,
                        success_orders,
                        failed_orders,
                        skipped_orders,
                        total_credits,
                        processed_credits,
                        started_at,
                        metadata
                    ) VALUES (?, ?, 'processing', ?, 0, 0, 0, 0, 0.00, 0.00, NOW(), ?)`,
                    [
                        batchId,
                        nextRunNo,
                        req.user.id,
                        JSON.stringify({
                            resumed: false
                        })
                    ]
                );

                runId = String(insertRun.insertId);
                run = {
                    id: runId,
                    run_no: nextRunNo
                };
            }

            // Đưa các Batch Item đang chờ hoặc đang xử lý
            // vào Run hiện tại.
            //
            // UNIQUE(run_id, batch_item_id) bảo đảm không tạo
            // trùng lịch sử khi tiếp tục Run.

            await conn.execute(
                `INSERT IGNORE INTO affiliate_credit_batch_run_items (
                    run_id,
                    batch_item_id,
                    order_id,
                    user_id,
                    commission_id,
                    reward_transaction_id,
                    credits_amount,
                    status,
                    started_at,
                    processed_at,
                    metadata
                )
                SELECT
                    ?,
                    i.id,
                    i.order_id,
                    i.user_id,
                    i.commission_id,
                    i.reward_transaction_id,
                    i.credits_amount,
                    CASE
                        WHEN i.status = 'processing'
                        THEN 'processing'
                        ELSE 'pending'
                    END,
                    NULL,
                    NULL,
                    JSON_OBJECT('recovered', i.status = 'processing')
                FROM affiliate_credit_batch_items i
                WHERE i.batch_id = ?
                  AND i.status IN ('pending', 'processing', 'failed')`,
                [runId, batchId]
            );

            // Đồng bộ tổng số Order và Credits dự kiến của Run.
            await conn.execute(
                `UPDATE affiliate_credit_batch_runs r
                 SET total_orders = (
                        SELECT COUNT(*)
                        FROM affiliate_credit_batch_run_items ri
                        WHERE ri.run_id = r.id
                    ),
                    total_credits = (
                        SELECT COALESCE(SUM(ri.credits_amount), 0.00)
                        FROM affiliate_credit_batch_run_items ri
                        WHERE ri.run_id = r.id
                    ),
                    updated_at = NOW()
                 WHERE r.id = ?`,
                [runId]
            );

            await conn.execute(
                `UPDATE affiliate_credit_batches
                 SET status = 'processing',
                     approved_by = COALESCE(approved_by, ?),
                     approved_at = COALESCE(approved_at, NOW()),
                     started_at = COALESCE(started_at, NOW()),
                     completed_at = NULL,
                     updated_at = NOW()
                 WHERE id = ?`,
                [req.user.id, batchId]
            );

            await conn.commit();
            transactionOpen = false;

            // -------------------------------------------------
            // 3. LẤY CÁC ITEM CẦN XỬ LÝ TRONG RUN
            // -------------------------------------------------

            const [items] = await conn.execute(
                `SELECT
                    i.*,
                    ri.id AS run_item_id,
                    ri.status AS run_item_status
                 FROM affiliate_credit_batch_items i
                 INNER JOIN affiliate_credit_batch_run_items ri
                    ON ri.batch_item_id = i.id
                   AND ri.run_id = ?
                 WHERE i.batch_id = ?
                    AND i.status IN ('pending', 'processing', 'failed')
                    AND ri.status IN ('pending', 'processing')
                 ORDER BY i.id ASC`,
                [runId, batchId]
            );

            const results = [];

            // -------------------------------------------------
            // 4. XỬ LÝ TỪNG ORDER
            // -------------------------------------------------

            for (const item of items) {
                const itemId = String(item.id);
                const runItemId = String(item.run_item_id);
                const orderId = String(item.order_id);

                // Claim Item trước khi xử lý.
                // Nếu không claim được thì không xử lý tiếp.

                await conn.beginTransaction();
                transactionOpen = true;

                const [claimCheckRows] = await conn.execute(
    `SELECT id
     FROM affiliate_credit_batch_items
     WHERE id = ?
       AND batch_id = ?
       AND status IN ('pending', 'processing', 'failed')
     LIMIT 1
     FOR UPDATE`,
    [itemId, batchId]
);

if (!claimCheckRows.length) {
    await conn.execute(
        `UPDATE affiliate_credit_batch_run_items
         SET status = 'skipped',
             error_code = 'CREDIT_BATCH_ITEM_ALREADY_PROCESSED',
             error_message = 'Batch Item is no longer available for processing',
             processed_at = NOW(),
             updated_at = NOW()
         WHERE id = ?
           AND run_id = ?
           AND status IN ('pending', 'processing', 'failed')`,
        [runItemId, runId]
    );

    await conn.commit();
    transactionOpen = false;

    results.push({
        orderId,
        status: "skipped",
        errorCode: "CREDIT_BATCH_ITEM_ALREADY_PROCESSED"
    });

    continue;
}

const [claimRows] = await conn.execute(
    `UPDATE affiliate_credit_batch_items
     SET status = 'processing',
         updated_at = NOW()
     WHERE id = ?
       AND batch_id = ?
       AND status IN ('pending', 'processing', 'failed')`,
    [itemId, batchId]
);

if (!claimRows.affectedRows) {
    await conn.execute(
        `UPDATE affiliate_credit_batch_run_items
         SET status = 'skipped',
             error_code = 'CREDIT_BATCH_ITEM_ALREADY_PROCESSED',
             error_message = 'Batch Item is no longer available for processing',
             processed_at = NOW(),
             updated_at = NOW()
         WHERE id = ?
           AND run_id = ?
           AND status IN ('pending', 'processing')`,
        [runItemId, runId]
    );

    await conn.commit();
    transactionOpen = false;

    results.push({
        orderId,
        status: "skipped",
        errorCode: "CREDIT_BATCH_ITEM_ALREADY_PROCESSED"
    });

    continue;
}

                await conn.execute(
                    `UPDATE affiliate_credit_batch_run_items
                     SET status = 'processing',
                         started_at = COALESCE(started_at, NOW()),
                         error_code = NULL,
                         error_message = NULL,
                         updated_at = NOW()
                     WHERE id = ?
                       AND run_id = ?
                       AND status IN ('pending', 'processing')`,
                    [runItemId, runId]
                );

                await conn.commit();
                transactionOpen = false;

                // Hàm ghi nhận lỗi đồng thời vào Batch Item
                // và Run Item.
                const markItemFailed = async (error) => {
                    const errorCode = String(
                        error.message ||
                        "CREDIT_PROCESS_FAILED"
                    ).slice(0, 100);

                    const errorMessage = String(
                        error.message ||
                        "Credit processing failed"
                    ).slice(0, 2000);

                    await conn.beginTransaction();
                    transactionOpen = true;

                    await conn.execute(
                        `UPDATE affiliate_credit_batch_items
                         SET status = 'failed',
                             error_code = ?,
                             error_message = ?,
                             processed_at = NOW(),
                             updated_at = NOW()
                         WHERE id = ?
                           AND batch_id = ?
                           AND status = 'processing'`,
                        [
                            errorCode,
                            errorMessage,
                            itemId,
                            batchId
                        ]
                    );

                    await conn.execute(
                        `UPDATE affiliate_credit_batch_run_items
                         SET status = 'failed',
                             error_code = ?,
                             error_message = ?,
                             processed_at = NOW(),
                             updated_at = NOW()
                         WHERE id = ?
                           AND run_id = ?
                           AND status = 'processing'`,
                        [
                            errorCode,
                            errorMessage,
                            runItemId,
                            runId
                        ]
                    );

                    await conn.commit();
                    transactionOpen = false;

                    results.push({
                        orderId,
                        status: "failed",
                        errorCode
                    });
                };

                // ---------------------------------------------
                // BƯỚC 4.1: KIỂM TRA LẠI ĐIỀU KIỆN ORDER
                // ---------------------------------------------

                try {
                    const context = await getCommissionOrderContext(
                        orderId
                    );

                    if (!context.eligibility.eligible) {
                        throw new Error(
                            context.eligibility.reasons.join(",") ||
                            "ORDER_NOT_ELIGIBLE"
                        );
                    }

                    if (
                        String(context.order.attributed_user_id) !==
                        String(item.user_id)
                    ) {
                        throw new Error("CREDIT_BATCH_USER_MISMATCH");
                    }

                    const currentNetAllocation =
                        context.settlement?.allocatedNetAmount;

                    let batchMetadata = {};

                    try {
                        batchMetadata = typeof item.metadata === "object"
                            ? item.metadata || {}
                            : JSON.parse(item.metadata || "{}");
                    } catch {
                        throw new Error("CREDIT_BATCH_METADATA_INVALID");
                    }

                    if (
                        !context.settlement ||
                        !context.settlement.settlementItemId ||
                        String(context.settlement.settlementItemId) !==
                            String(batchMetadata.settlementItemId) ||
                        String(context.settlement.id) !==
                            String(batchMetadata.settlementId) ||
                        batchMetadata.creditsSource !== "settlement_item_net" ||
                        creditsToMinor(currentNetAllocation) !==
                            creditsToMinor(item.credits_amount)
                    ) {
                        throw new Error("CREDIT_BATCH_AMOUNT_CHANGED");
                    }

                } catch (error) {
                    await markItemFailed(error);
                    continue;
                }

                // ---------------------------------------------
                // BƯỚC 4.2: GỌI COMMISSION SERVICE
                // ---------------------------------------------

                let commissionResult = null;

                try {
                    commissionResult =
                        await commissionService.processOrderCommission(
                            orderId
                        );

                    if (!commissionResult?.success) {
                        throw new Error(
                            "AFFILIATE_COMMISSION_PROCESS_FAILED"
                        );
                    }

                } catch (error) {
                    await markItemFailed(error);
                    continue;
                }

                // ---------------------------------------------
                // BƯỚC 4.3:  Xác minh Commission và Reward Ledger đã được ghi nhận.
                // ---------------------------------------------

const [commissionRows] = await conn.execute(
    `SELECT
        id,
        reward_transaction_id,
        amount,
        currency,
        status
     FROM affiliate_commissions
     WHERE order_id = ?
       AND status = 'confirmed'
       AND reward_transaction_id IS NOT NULL
     ORDER BY id DESC
     LIMIT 1`,
    [orderId]
);

const commissionRow = commissionRows[0] || null;

const commissionId =
    commissionResult.commissionId ||
    commissionRow?.id ||
    null;

const rewardTransactionId =
    commissionResult.rewardTransactionId ||
    commissionRow?.reward_transaction_id ||
    null;

if (!commissionId || !rewardTransactionId) {
    throw new Error(
        "CREDIT_BATCH_REWARD_TRANSACTION_NOT_FOUND"
    );
}

// Xác minh giao dịch Credits thực sự tồn tại.
const [rewardRows] = await conn.execute(
    `SELECT
        id,
        user_id,
        type,
        source,
        amount,
        reference_type,
        reference_id
     FROM reward_transactions
     WHERE id = ?
     LIMIT 1`,
    [rewardTransactionId]
);

const rewardRow = rewardRows[0] || null;

if (
    !rewardRow ||
    String(rewardRow.user_id) !== String(item.user_id) ||
    rewardRow.type !== "credit" ||
    rewardRow.source !== "affiliate" ||
    rewardRow.reference_type !== "affiliate_commission" ||
    String(rewardRow.reference_id) !== String(commissionId)
) {
    throw new Error(
        "CREDIT_BATCH_REWARD_TRANSACTION_INVALID"
    );
}
                // ---------------------------------------------
                // BƯỚC 4.4: GHI NHẬN THÀNH CÔNG
                //
                // Hai bảng cập nhật cùng transaction.
                // ---------------------------------------------

                await conn.beginTransaction();
                transactionOpen = true;

                await conn.execute(
                    `UPDATE affiliate_credit_batch_items
                     SET commission_id = ?,
                         reward_transaction_id = ?,
                         status = 'succeeded',
                         error_code = NULL,
                         error_message = NULL,
                         processed_at = NOW(),
                         updated_at = NOW()
                     WHERE id = ?
                       AND batch_id = ?
                       AND status = 'processing'`,
                    [
                        commissionId,
                        rewardTransactionId,
                        itemId,
                        batchId
                    ]
                );

                await conn.execute(
                    `UPDATE affiliate_credit_batch_run_items
                     SET commission_id = ?,
                         reward_transaction_id = ?,
                         status = 'succeeded',
                         error_code = NULL,
                         error_message = NULL,
                         processed_at = NOW(),
                         updated_at = NOW()
                     WHERE id = ?
                       AND run_id = ?
                       AND status = 'processing'`,
                    [
                        commissionId,
                        rewardTransactionId,
                        runItemId,
                        runId
                    ]
                );

                await conn.commit();
                transactionOpen = false;

                results.push({
                    orderId,
                    status: "succeeded",
                    duplicate: Boolean(commissionResult.duplicate),
                    commissionId,
                    rewardTransactionId,
                    creditsAmount: String(item.credits_amount)
                });
            }

            // -------------------------------------------------
            // 5. TỔNG KẾT RUN
            // -------------------------------------------------

            const [runSummaryRows] = await conn.execute(
                `SELECT
                    COUNT(*) AS total_orders,

                    COALESCE(SUM(status = 'succeeded'), 0)
                        AS success_orders,

                    COALESCE(SUM(status = 'failed'), 0)
                        AS failed_orders,

                    COALESCE(SUM(status = 'skipped'), 0)
                        AS skipped_orders,

                    COALESCE(SUM(status = 'pending'), 0)
                        AS pending_orders,

                    COALESCE(SUM(status = 'processing'), 0)
                        AS processing_orders,

                    COALESCE(
                        SUM(
                            CASE
                                WHEN status = 'succeeded'
                                THEN credits_amount
                                ELSE 0
                            END
                        ),
                        0.00
                    ) AS processed_credits

                 FROM affiliate_credit_batch_run_items
                 WHERE run_id = ?`,
                [runId]
            );

            const runSummary = runSummaryRows[0];

            const runSuccess = Number(
                runSummary.success_orders || 0
            );

            const runFailed = Number(
                runSummary.failed_orders || 0
            );

            const runSkipped = Number(
                runSummary.skipped_orders || 0
            );

            const runPending = Number(
                runSummary.pending_orders || 0
            );

            const runProcessing = Number(
                runSummary.processing_orders || 0
            );

            let runStatus = "processing";

            if (runPending === 0 && runProcessing === 0) {
                if (runFailed || runSkipped) {
                    runStatus = runSuccess
                        ? "completed_with_errors"
                        : "failed";
                } else {
                    runStatus = "completed";
                }
            }

            await conn.execute(
                `UPDATE affiliate_credit_batch_runs
                 SET status = ?,
                     total_orders = ?,
                     success_orders = ?,
                     failed_orders = ?,
                     skipped_orders = ?,
                     processed_credits = ?,
                     completed_at = ?,
                     updated_at = NOW()
                 WHERE id = ?
                   AND batch_id = ?`,
                [
                    runStatus,
                    Number(runSummary.total_orders || 0),
                    runSuccess,
                    runFailed,
                    runSkipped,
                    String(runSummary.processed_credits || "0.00"),
                    runStatus === "processing" ? null : new Date(),
                    runId,
                    batchId
                ]
            );

            // -------------------------------------------------
            // 6. TỔNG KẾT TOÀN BỘ BATCH
            // -------------------------------------------------

            const [batchSummaryRows] = await conn.execute(
                `SELECT
                    COUNT(*) AS total_orders,

                    COALESCE(SUM(status = 'succeeded'), 0)
                        AS success_orders,

                    COALESCE(SUM(status = 'failed'), 0)
                        AS failed_orders,

                    COALESCE(SUM(status = 'skipped'), 0)
                        AS skipped_orders,

                    COALESCE(SUM(status = 'pending'), 0)
                        AS pending_orders,

                    COALESCE(SUM(status = 'processing'), 0)
                        AS processing_orders,

                    COALESCE(
                        SUM(
                            CASE
                                WHEN status = 'succeeded'
                                THEN credits_amount
                                ELSE 0
                            END
                        ),
                        0.00
                    ) AS processed_credits

                 FROM affiliate_credit_batch_items
                 WHERE batch_id = ?`,
                [batchId]
            );

            const summary = batchSummaryRows[0];

            const successOrders = Number(
                summary.success_orders || 0
            );

            const failedOrders = Number(
                summary.failed_orders || 0
            );

            const skippedOrders = Number(
                summary.skipped_orders || 0
            );

            const pendingOrders = Number(
                summary.pending_orders || 0
            );

            const processingOrders = Number(
                summary.processing_orders || 0
            );

            let finalStatus = "processing";

            if (pendingOrders === 0 && processingOrders === 0) {
                if (failedOrders || skippedOrders) {
                    finalStatus = successOrders
                        ? "completed_with_errors"
                        : "failed";
                } else {
                    finalStatus = "completed";
                }
            }

            await conn.execute(
                `UPDATE affiliate_credit_batches
                 SET status = ?,
                     success_orders = ?,
                     failed_orders = ?,
                     skipped_orders = ?,
                     processed_credits = ?,
                     completed_at = ?,
                     updated_at = NOW()
                 WHERE id = ?`,
                [
                    finalStatus,
                    successOrders,
                    failedOrders,
                    skippedOrders,
                    String(summary.processed_credits || "0.00"),
                    finalStatus === "processing" ? null : new Date(),
                    batchId
                ]
            );

            // -------------------------------------------------
            // 7. TRẢ KẾT QUẢ
            // -------------------------------------------------

            return res.json({
                success: true,

                message: finalStatus === "processing"
                    ? "CREDIT_BATCH_REMAINS_PROCESSING"
                    : "CREDIT_BATCH_PROCESSING_FINISHED",

                batch: {
                    id: batchId,
                    status: finalStatus,
                    totalOrders: Number(summary.total_orders || 0),
                    successOrders,
                    failedOrders,
                    skippedOrders,
                    pendingOrders,
                    processingOrders,
                    processedCredits: String(
                        summary.processed_credits || "0.00"
                    )
                },

                run: {
                    id: runId,
                    runNo: Number(run.run_no || 1),
                    status: runStatus,
                    totalOrders: Number(
                        runSummary.total_orders || 0
                    ),
                    successOrders: runSuccess,
                    failedOrders: runFailed,
                    skippedOrders: runSkipped,
                    pendingOrders: runPending,
                    processingOrders: runProcessing,
                    processedCredits: String(
                        runSummary.processed_credits || "0.00"
                    )
                },

                results
            });

        } catch (error) {
            if (transactionOpen) {
                try {
                    await conn.rollback();
                } catch (_) {}
            }

            return sendError(res, error);

        } finally {
            if (lockAcquired && lockName) {
                try {
                    await conn.execute(
                        `SELECT RELEASE_LOCK(?)`,
                        [lockName]
                    );
                } catch (_) {}
            }

            conn.release();
        }
    }
);


router.get(
    "/credits/batches/:id/runs",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const batchId = positiveId(
                req.params.id,
                "INVALID_CREDIT_BATCH_ID"
            );

            const pageInfo = pagination(req.query);

            const [batchRows] = await db.execute(
                `SELECT id, batch_code
                 FROM affiliate_credit_batches
                 WHERE id = ?
                 LIMIT 1`,
                [batchId]
            );

            if (!batchRows.length) {
                throw new Error("CREDIT_BATCH_NOT_FOUND");
            }

            const [countRows] = await db.execute(
                `SELECT COUNT(*) AS total
                 FROM affiliate_credit_batch_runs
                 WHERE batch_id = ?`,
                [batchId]
            );

            const total = Number(countRows[0]?.total || 0);
            const totalPages = Math.max(
                1,
                Math.ceil(total / pageInfo.limit)
            );

            const [runs] = await db.execute(
                `SELECT
                    id,
                    batch_id,
                    run_no,
                    status,
                    triggered_by,
                    total_orders,
                    success_orders,
                    failed_orders,
                    skipped_orders,
                    total_credits,
                    processed_credits,
                    started_at,
                    completed_at,
                    error_message,
                    created_at,
                    updated_at
                 FROM affiliate_credit_batch_runs
                 WHERE batch_id = ?
                 ORDER BY run_no DESC
                 LIMIT ?
                 OFFSET ?`,
                [
                    batchId,
                    pageInfo.limit,
                    pageInfo.offset
                ]
            );

            return res.json({
                success: true,
                batch: {
                    id: batchId,
                    batchCode: batchRows[0].batch_code
                },
                pagination: {
                    page: pageInfo.page,
                    limit: pageInfo.limit,
                    total,
                    totalPages
                },
                runs: runs.map((run) => ({
                    id: String(run.id),
                    runNo: Number(run.run_no),
                    status: run.status,
                    triggeredBy: run.triggered_by,
                    totalOrders: Number(run.total_orders || 0),
                    successOrders: Number(run.success_orders || 0),
                    failedOrders: Number(run.failed_orders || 0),
                    skippedOrders: Number(run.skipped_orders || 0),
                    totalCredits: String(run.total_credits || "0.00"),
                    processedCredits: String(
                        run.processed_credits || "0.00"
                    ),
                    startedAt: run.started_at,
                    completedAt: run.completed_at,
                    errorMessage: run.error_message,
                    createdAt: run.created_at
                }))
            });

        } catch (error) {
            return sendError(res, error);
        }
    }
);


router.get(
    "/credits/batches/:id/runs/:runId",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const batchId = positiveId(
                req.params.id,
                "INVALID_CREDIT_BATCH_ID"
            );

            const runId = positiveId(
                req.params.runId,
                "INVALID_CREDIT_BATCH_ID"
            );

            const pageInfo = pagination(req.query);

            const [runRows] = await db.execute(
                `SELECT
                    r.*,
                    b.batch_code
                 FROM affiliate_credit_batch_runs r
                 INNER JOIN affiliate_credit_batches b
                    ON b.id = r.batch_id
                 WHERE r.id = ?
                   AND r.batch_id = ?
                 LIMIT 1`,
                [runId, batchId]
            );

            if (!runRows.length) {
                throw new Error("CREDIT_BATCH_RUN_NOT_FOUND");
            }

            const run = runRows[0];

            const [countRows] = await db.execute(
                `SELECT COUNT(*) AS total
                 FROM affiliate_credit_batch_run_items
                 WHERE run_id = ?`,
                [runId]
            );

            const total = Number(countRows[0]?.total || 0);

            const totalPages = Math.max(
                1,
                Math.ceil(total / pageInfo.limit)
            );

            const [items] = await db.execute(
                `SELECT
                    ri.id,
                    ri.run_id,
                    ri.batch_item_id,
                    ri.order_id,
                    ri.user_id,
                    ri.commission_id,
                    ri.reward_transaction_id,
                    ri.credits_amount,
                    ri.status,
                    ri.error_code,
                    ri.error_message,
                    ri.started_at,
                    ri.processed_at,
                    ri.metadata,
                    ri.created_at,
                    ri.updated_at
                 FROM affiliate_credit_batch_run_items ri
                 WHERE ri.run_id = ?
                 ORDER BY ri.id ASC
                 LIMIT ?
                 OFFSET ?`,
                [
                    runId,
                    pageInfo.limit,
                    pageInfo.offset
                ]
            );

            return res.json({
                success: true,

                batch: {
                    id: String(batchId),
                    batchCode: run.batch_code
                },

                run: {
                    id: String(run.id),
                    runNo: Number(run.run_no),
                    status: run.status,
                    triggeredBy: run.triggered_by,
                    totalOrders: Number(run.total_orders || 0),
                    successOrders: Number(run.success_orders || 0),
                    failedOrders: Number(run.failed_orders || 0),
                    skippedOrders: Number(run.skipped_orders || 0),
                    totalCredits: String(run.total_credits || "0.00"),
                    processedCredits: String(
                        run.processed_credits || "0.00"
                    ),
                    startedAt: run.started_at,
                    completedAt: run.completed_at,
                    metadata: run.metadata,
                    errorMessage: run.error_message,
                    createdAt: run.created_at
                },

                pagination: {
                    page: pageInfo.page,
                    limit: pageInfo.limit,
                    total,
                    totalPages
                },

                items: items.map((item) => ({
                    id: String(item.id),
                    batchItemId: String(item.batch_item_id),
                    orderId: String(item.order_id),
                    userId: item.user_id,
                    commissionId: item.commission_id
                        ? String(item.commission_id)
                        : null,
                    rewardTransactionId: item.reward_transaction_id
                        ? String(item.reward_transaction_id)
                        : null,
                    creditsAmount: String(item.credits_amount),
                    status: item.status,
                    errorCode: item.error_code,
                    errorMessage: item.error_message,
                    startedAt: item.started_at,
                    processedAt: item.processed_at,
                    metadata: item.metadata,
                    createdAt: item.created_at
                }))
            });

        } catch (error) {
            return sendError(res, error);
        }
    }
);


// GET /credits/batches
// Danh sách các đợt duyệt Credits.

router.get(
    "/credits/batches",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const { page, limit, offset } = pagination(req.query);

            const status = optionalEnum(
                req.query.status,
                [
                    "draft",
                    "processing",
                    "completed",
                    "completed_with_errors",
                    "failed",
                    "cancelled"
                ],
                "INVALID_CREDIT_BATCH_STATUS"
            );

            const conditions = [];
            const params = [];

            if (status) {
                conditions.push("b.status = ?");
                params.push(status);
            }

            const whereSql = conditions.length
                ? `WHERE ${conditions.join(" AND ")}`
                : "";

            const [rows] = await db.execute(
                `SELECT
                    b.id,
                    b.batch_code,
                    b.status,
                    b.total_users,
                    b.total_orders,
                    b.total_credits,
                    b.success_orders,
                    b.failed_orders,
                    b.skipped_orders,
                    b.processed_credits,
                    b.created_by,
                    b.approved_by,
                    b.approved_at,
                    b.started_at,
                    b.completed_at,
                    b.created_at
                 FROM affiliate_credit_batches b
                 ${whereSql}
                 ORDER BY b.id DESC
                 LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );

            const [countRows] = await db.execute(
                `SELECT COUNT(*) AS total
                 FROM affiliate_credit_batches b
                 ${whereSql}`,
                params
            );

            const total = Number(countRows[0]?.total || 0);

            return res.json({
                success: true,
                batches: rows,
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


// GET /credits/batches/:id
// Chi tiết batch và kết quả từng Order.

router.get(
    "/credits/batches/:id",
    requireContributorPermission("affiliate.view"),
    async (req, res) => {
        try {
            const batchId = positiveId(
                req.params.id,
                "INVALID_CREDIT_BATCH_ID"
            );

            const [batchRows] = await db.execute(
                `SELECT *
                 FROM affiliate_credit_batches
                 WHERE id = ?
                 LIMIT 1`,
                [batchId]
            );

            if (!batchRows.length) {
                throw new Error("CREDIT_BATCH_NOT_FOUND");
            }

            const { page, limit, offset } = pagination(req.query);

            const [items] = await db.execute(
                `SELECT
                    i.id,
                    i.batch_id,
                    i.order_id,
                    i.user_id,
                    i.commission_id,
                    i.reward_transaction_id,
                    i.credits_amount,
                    i.status,
                    i.error_code,
                    i.error_message,
                    i.processed_at,
                    i.metadata,
                    i.created_at
                 FROM affiliate_credit_batch_items i
                 WHERE i.batch_id = ?
                 ORDER BY i.id ASC
                 LIMIT ? OFFSET ?`,
                [batchId, limit, offset]
            );

            const [countRows] = await db.execute(
                `SELECT COUNT(*) AS total
                 FROM affiliate_credit_batch_items
                 WHERE batch_id = ?`,
                [batchId]
            );

            const total = Number(countRows[0]?.total || 0);

            return res.json({
                success: true,
                batch: batchRows[0],
                items,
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

module.exports = router;
