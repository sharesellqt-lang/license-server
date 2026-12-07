
"use strict";

const express = require("express");
const router = express.Router();

const auth = require("../middleware/auth");
const requireContributorPermission = require("../middleware/requireContributorPermission");

const fashionAdminService = require("../services/affiliate.fashion.admin.service");
const fashionService =
    require("../services/affiliate.fashion.service");

router.use(auth);

const canView = requireContributorPermission("affiliate.view");
const canManage = requireContributorPermission("affiliate.manage");

function getProductId(req, res) {
    const productId = Number.parseInt(req.params.productId, 10);

    if (!Number.isSafeInteger(productId) || productId <= 0) {
        res.status(400).json({
            success: false,
            error: "INVALID_AFFILIATE_PRODUCT_ID"
        });

        return null;
    }

    return productId;
}

function handleError(res, error) {
    const code = error?.message || "FASHION_ADMIN_ERROR";

    const badRequestErrors = new Set([
        "INVALID_FASHION_FIELDS",
        "FASHION_FIELDS_REQUIRED",
        "TOO_MANY_FASHION_FIELDS",
        "FASHION_FIELD_NOT_ALLOWED",
        "INVALID_FASHION_FIELD_VALUE",
        "FASHION_FIELD_VALUE_TOO_LONG",
        "FASHION_CONFIRM_FIELDS_REQUIRED"
    ]);

    if (code === "FASHION_PRODUCT_NOT_FOUND" ||
        code === "AFFILIATE_PRODUCT_NOT_FOUND") {
        return res.status(404).json({
            success: false,
            error: code
        });
    }

    if (badRequestErrors.has(code)) {
        return res.status(400).json({
            success: false,
            error: code
        });
    }

    console.error("[AFFILIATE FASHION ADMIN]", error);

    return res.status(500).json({
        success: false,
        error: "FASHION_ADMIN_ERROR"
    });
}

// =====================================================
// GET /api/affiliate/admin/fashion/products
// Danh sách sản phẩm và trạng thái phân tích
// =====================================================

router.get(
    "/products",
    canView,
    async (req, res) => {
        try {
            const result = await fashionAdminService.listProducts({
                page: req.query.page,
                limit: req.query.limit,
                keyword: req.query.keyword,
                reviewStatus: req.query.reviewStatus,
                analysisStatus: req.query.analysisStatus
            });

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return handleError(res, error);
        }
    }
);

// =====================================================
// POST /api/affiliate/admin/fashion/reanalyze-all
// Đưa toàn bộ sản phẩm vào hàng đợi phân tích lại
// =====================================================

router.post(
    "/reanalyze-all",
    canManage,
    async (req, res) => {
        try {
            const result =
                await fashionAdminService.reanalyzeAllProducts(
                    req.user.id
                );

            return res.json({
                success: true,
                message: "FASHION_REANALYSIS_ALL_QUEUED",
                ...result
            });
        } catch (error) {
            return handleError(res, error);
        }
    }
);
// =====================================================
// GET /api/affiliate/admin/fashion/products/:productId
// Chi tiết metadata + lịch sử phân tích/duyệt
// =====================================================

router.get(
    "/products/:productId",
    canView,
    async (req, res) => {
        try {
            const productId = getProductId(req, res);
            if (!productId) return;

            const result = await fashionAdminService.getProductDetail(
                productId
            );

            return res.json({
                success: true,
                ...result
            });
        } catch (error) {
            return handleError(res, error);
        }
    }
);

// =====================================================
// PATCH /api/affiliate/admin/fashion/products/:productId
// Admin chỉnh sửa metadata và xác nhận các trường đã sửa
// =====================================================

router.patch(
    "/products/:productId",
    canManage,
    async (req, res) => {
        try {
            const productId = getProductId(req, res);
            if (!productId) return;

            const result = await fashionAdminService.updateFields(
                productId,
                req.user.id,
                req.body?.fields,
                req.body?.note
            );

            return res.json({
                success: true,
                message: "FASHION_METADATA_UPDATED",
                product: result
            });
        } catch (error) {
            return handleError(res, error);
        }
    }
);

// =====================================================
// POST /api/affiliate/admin/fashion/products/:productId/confirm
// Xác nhận một hoặc nhiều trường metadata
// =====================================================

router.post(
    "/products/:productId/confirm",
    canManage,
    async (req, res) => {
        try {
            const productId = getProductId(req, res);
            if (!productId) return;

            const result = await fashionAdminService.confirmFields(
                productId,
                req.user.id,
                req.body?.fields ?? null,
                req.body?.note
            );

            return res.json({
                success: true,
                message: "FASHION_METADATA_CONFIRMED",
                product: result
            });
        } catch (error) {
            return handleError(res, error);
        }
    }
);


// =====================================================
// POST /api/affiliate/admin/fashion/backfill-styles
// Ánh xạ styles cho dữ liệu Fashion đã tồn tại
// =====================================================

router.post(
    "/backfill-styles",
    canManage,
    async (req, res) => {
        try {
            const result =
                await fashionService.backfillFashionStyles({
                    batchSize: 100
                });

            return res.json({
                success: true,
                message: "FASHION_STYLE_BACKFILL_COMPLETED",
                stats: result
            });

        } catch (error) {
            return handleError(res, error);
        }
    }
);

// =====================================================
// POST /api/affiliate/admin/fashion/products/:productId/reanalyze
// Đưa sản phẩm vào hàng đợi phân tích lại
// =====================================================

router.post(
    "/products/:productId/reanalyze",
    canManage,
    async (req, res) => {
        try {
            const productId = getProductId(req, res);
            if (!productId) return;

            const result = await fashionAdminService.reanalyzeProduct(
                productId,
                req.user.id,
                req.body?.note
            );

            return res.json({
                success: true,
                message: "FASHION_REANALYSIS_QUEUED",
                ...result
            });
        } catch (error) {
            return handleError(res, error);
        }
    }
);

module.exports = router;
