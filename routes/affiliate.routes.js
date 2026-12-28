
"use strict";

const express = require("express");
const router = express.Router();

const auth = require("../middleware/auth");
const db = require("../db");
const cloudinary = require("../config/cloudinary");

const productService = require("../services/affiliate.product.service");
const trackingService = require("../services/affiliate.tracking.service");
const applicationService = require("../services/affiliate.application.service");
const contributorPermissionService =
    require("../services/contributor.permission.service");

const requireContributorPermission =
    require("../middleware/requireContributorPermission");

const ERROR_STATUS = {
    INVALID_USER_ID: 400,
    INVALID_PRODUCT_ID: 400,
    INVALID_AFFILIATE_PRODUCT_ID: 400,
    INVALID_AFFILIATE_NETWORK_ID: 400,
    INVALID_CATEGORY_ID: 400,
    INVALID_PAGE: 400,
    INVALID_LIMIT: 400,
    INVALID_SEARCH: 400,
    INVALID_AFFILIATE_CLICK_CODE: 400,
    INVALID_AFFILIATE_DESTINATION: 400,
    INVALID_COMMISSION_ORDER_ID: 400,
    INVALID_COMMISSION_EVENT_TYPE: 400,
    INVALID_COMMISSION_STATUS: 400,
    INVALID_AFFILIATE_ORDER_STATUS: 400,
    INVALID_AFFILIATE_PAYMENT_STATUS: 400,
    INVALID_AFFILIATE_ATTRIBUTION_STATUS: 400,
    AFFILIATE_POLICY_NOT_FOUND: 404,
    AFFILIATE_POLICY_NOT_ACTIVE: 409,
    AFFILIATE_POLICY_ACCEPTANCE_REQUIRED: 400,
    AFFILIATE_POLICY_VERSION_MISMATCH: 409,
    INVALID_AFFILIATE_POLICY_VERSION: 400,

    AFFILIATE_PRODUCT_NOT_FOUND: 404,
    AFFILIATE_CLICK_NOT_FOUND: 404,

    AFFILIATE_PRODUCT_NOT_ACTIVE: 409,
    AFFILIATE_PRODUCT_INACTIVE: 409,
    AFFILIATE_NETWORK_INACTIVE: 409,
    AFFILIATE_CLICK_NOT_ELIGIBLE: 409,
    UNSUPPORTED_AFFILIATE_NETWORK: 409,
    AFFILIATE_CLICK_DESTINATION_MISMATCH: 409,
    AFFILIATE_APPLICATION_ALREADY_APPROVED: 409,
    AFFILIATE_MULTIPLE_ACTIVE_POLICIES: 409,
    // AFFILIATE APPLICATION
    INVALID_APPLICATION_DATA: 400,
    INVALID_APPLICATION_FULL_NAME: 400,
    INVALID_APPLICATION_PHONE: 400,
    INVALID_APPLICATION_EMAIL: 400,
    INVALID_APPLICATION_CHANNEL_TYPE: 400,
    INVALID_APPLICATION_CHANNEL_URL: 400,
    INVALID_APPLICATION_AUDIENCE_SIZE: 400,
    INVALID_APPLICATION_PROMOTION_METHOD: 400,
    INVALID_APPLICATION_EXPERIENCE: 400,
    INVALID_APPLICATION_MOTIVATION: 400,

    AFFILIATE_APPLICATION_ALREADY_PENDING: 409,
    AFFILIATE_APPLICATION_ALREADY_APPROVED: 409,

    USER_NOT_FOUND: 404,
};

function decimalToMinor(value) {
    const raw = String(value ?? "0").trim();

    if (!/^-?\d+(?:\.\d{1,2})?$/.test(raw)) {
        throw new Error(`Invalid decimal amount: ${raw}`);
    }

    const negative = raw.startsWith("-");
    const normalized = negative ? raw.slice(1) : raw;
    const [whole, fraction = ""] = normalized.split(".");

    const minor =
        BigInt(whole) * 100n +
        BigInt(fraction.padEnd(2, "0"));

    return negative ? -minor : minor;
}

function minorToDecimal(value) {
    const amount = BigInt(value);
    const negative = amount < 0n;
    const absolute = negative ? -amount : amount;

    const whole = absolute / 100n;
    const fraction = String(absolute % 100n).padStart(2, "0");

    return `${negative ? "-" : ""}${whole}.${fraction}`;
}

function getErrorStatus(error) {
    return ERROR_STATUS[error.message] || 500;
}

function handleError(res, error) {
    const status = getErrorStatus(error);

    if (status === 500) {
        console.error("[AFFILIATE ERROR]", error);
    }

    return res.status(status).json({
        success: false,
        code: error.message || "AFFILIATE_OPERATION_FAILED",
        message: status === 500
            ? "Có lỗi xảy ra khi xử lý Affiliate"
            : error.message
    });
}

function positiveId(value, errorCode = "INVALID_USER_ID") {
    const id = Number(value);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(errorCode);
    }

    return id;
}

function optionalPositiveId(value, errorCode) {
    if (value === undefined || value === null || value === "") {
        return null;
    }

    return positiveId(value, errorCode);
}

function optionalEnum(value, allowed, errorCode) {
    if (value === undefined || value === null || value === "") {
        return null;
    }

    const normalized = String(value).trim();

    if (!allowed.includes(normalized)) {
        throw new Error(errorCode);
    }

    return normalized;
}

function optionalText(value, errorCode = "INVALID_SEARCH", maxLength = 100) {
    if (value === undefined || value === null || value === "") {
        return "";
    }

    if (typeof value !== "string") {
        throw new Error(errorCode);
    }

    const normalized = value.trim();

    if (normalized.length > maxLength) {
        throw new Error(errorCode);
    }

    return normalized;
}

function pagination(query = {}) {
    const page = query.page === undefined ? 1 : Number(query.page);
    const limit = query.limit === undefined ? 20 : Number(query.limit);

    if (!Number.isSafeInteger(page) || page < 1) {
        throw new Error("INVALID_PAGE");
    }

    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("INVALID_LIMIT");
    }

    return {
        page,
        limit,
        offset: (page - 1) * limit
    };
}

function getAuthenticatedUserId(req) {
    return positiveId(req.user?.id, "INVALID_USER_ID");
}

async function requireApprovedAffiliate(req, res, next) {
    try {
        const userId = getAuthenticatedUserId(req);

        const applications =
            await applicationService.getMyApplications(userId);

        const latestApplication = Array.isArray(applications)
            ? applications[0]
            : null;

        const isApproved =
            String(latestApplication?.status || "")
                .trim()
                .toLowerCase() === "approved";

        if (!isApproved) {
            return res.status(403).json({
                success: false,
                code: "AFFILIATE_MEMBERSHIP_REQUIRED",
                message: "Bạn cần có hồ sơ Affiliate được duyệt để sử dụng chức năng này."
            });
        }

        return next();
    } catch (error) {
        console.error(
            "[AFFILIATE MEMBERSHIP CHECK ERROR]",
            error
        );

        return res.status(500).json({
            success: false,
            code: "AFFILIATE_MEMBERSHIP_CHECK_FAILED",
            message: "Không thể xác minh trạng thái thành viên Affiliate."
        });
    }
}

/* =====================================================
   PUBLIC REDIRECT + CLICK TRACKING
===================================================== */

router.get("/go/:clickCode", async (req, res) => {
    try {
        const destination = await trackingService.getClickDestination(
            req.params.clickCode,
            {
                ip: req.ip,
                userAgent: req.get("user-agent")
            }
        );

        return res.redirect(302, destination);

    } catch (error) {
        const status = getErrorStatus(error);

        return res.status(status).send(
            status === 404
                ? "Affiliate link không tồn tại."
                : status === 409
                    ? "Affiliate link hiện không khả dụng."
                    : status === 500
                        ? "Không thể xử lý Affiliate link."
                        : "Affiliate link không hợp lệ."
        );
    }
});

/* =====================================================
   PUBLIC BUY - DIRECT LAZADA REDIRECT
   Không yêu cầu đăng nhập hoặc quyền tiếp thị.
===================================================== */

router.get("/buy/:productId", async (req, res) => {
    try {
        const destination =
            await trackingService.getProductDestination(
                req.params.productId
            );

        return res.redirect(302, destination);

    } catch (error) {
        const status = getErrorStatus(error);

        if (status === 500) {
            console.error("[AFFILIATE PUBLIC BUY]", error);
        }

        return res.status(status).send(
            status === 404
                ? "Sản phẩm không tồn tại."
                : status === 409
                    ? "Sản phẩm hiện không khả dụng."
                    : status === 500
                        ? "Không thể chuyển đến trang bán hàng."
                        : "Thông tin sản phẩm không hợp lệ."
        );
    }
});
/* GET CATEGORIES */

router.get("/categories", async (req, res) => {
    try {
        const categories = await productService.getCategories();

        return res.json({
            success: true,
            categories
        });
    } catch (error) {
        return handleError(res, error);
    }
});

/* GET PRODUCTS */

router.get("/products", async (req, res) => {
    try {
        const result = await productService.getProducts(req.query);

        return res.json({
            success: true,
            ...result
        });
    } catch (error) {
        return handleError(res, error);
    }
});

/* GET PRODUCT DETAIL */

router.get("/products/:id", async (req, res) => {
    try {
        const product = await productService.getProductDetail(
            req.params.id
        );

        return res.json({
            success: true,
            product
        });
    } catch (error) {
        return handleError(res, error);
    }
});


/* =====================================================
   PUBLIC: PRODUCT SOCIAL SHARE PREVIEW
   Cung cấp Open Graph và Twitter Card cho crawler.
   Trình duyệt thông thường chuyển đến trang chi tiết.
===================================================== */


/* =====================================================
   PUBLIC: PRODUCT SOCIAL SHARE PREVIEW
   Open Graph dùng ảnh gốc.
   Twitter Card dùng ảnh JPEG tối ưu qua Cloudinary.
===================================================== */

router.get("/share/:productId", async (req, res) => {
    try {
        const productId = String(req.params.productId || "");

        if (!/^[1-9]\d*$/.test(productId)) {
            return res.status(400).send("Mã sản phẩm không hợp lệ.");
        }

        const product = await productService.getProductDetail(productId);

        const frontendUrl = "https://sharesell.net";

        const detailUrl =
            `${frontendUrl}/affiliate/product-detail.html?id=${encodeURIComponent(product.id)}`;

        const shareUrl =
            `${frontendUrl}/affiliate/share/${encodeURIComponent(product.id)}`;

        const title = String(
            product.title || "Sản phẩm Affiliate"
        ).trim();

        const description = String(
            product.short_description ||
            "Xem chi tiết sản phẩm tại ShareSell."
        ).trim();

        const imageUrl = String(product.image_url || "").trim();

        const escapeHTML = value => String(value ?? "").replace(
            /[&<>"']/g,
            char => ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;"
            })[char]
        );

        function absoluteHttpUrl(value) {
            try {
                const parsed = new URL(value);

                if (!["http:", "https:"].includes(parsed.protocol)) {
                    return "";
                }

                return parsed.href;
            } catch {
                return "";
            }
        }

        const safeImageUrl = absoluteHttpUrl(imageUrl);

        if (!safeImageUrl) {
            return res.status(404).send(
                "Sản phẩm chưa có ảnh hợp lệ."
            );
        }

        const userAgent = String(req.get("user-agent") || "");

        const isCrawler =
            /facebookexternalhit|Facebot|Twitterbot|Xbot|LinkedInBot|TelegramBot|WhatsApp/i
                .test(userAgent);

        res.set({
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=300",
            "X-Content-Type-Options": "nosniff"
        });

        if (!isCrawler) {
            return res.redirect(302, detailUrl);
        }

        // Tạo URL JPEG 1200x630 qua Cloudinary Fetch.
        // c_pad giữ nguyên toàn bộ ảnh, không crop sản phẩm.
        const twitterImageUrl = cloudinary.url(
            safeImageUrl,
            {
                type: "fetch",
                secure: true,
                format: "jpg",
                transformation: [
                    {
                        width: 1200,
                        height: 630,
                        crop: "pad",
                        background: "white"
                    }
                ]
            }
        );

        const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">

<title>${escapeHTML(title)} - ShareSell</title>

<meta name="description" content="${escapeHTML(description)}">

<link rel="canonical" href="${escapeHTML(detailUrl)}">

<meta property="og:type" content="product">
<meta property="og:site_name" content="ShareSell">
<meta property="og:title" content="${escapeHTML(title)}">
<meta property="og:description" content="${escapeHTML(description)}">
<meta property="og:image" content="${escapeHTML(safeImageUrl)}">
<meta property="og:image:alt" content="${escapeHTML(title)}">
<meta property="og:url" content="${escapeHTML(shareUrl)}">

<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHTML(title)}">
<meta name="twitter:description" content="${escapeHTML(description)}">
<meta name="twitter:image" content="${escapeHTML(twitterImageUrl)}">
<meta name="twitter:image:alt" content="${escapeHTML(title)}">

</head>
<body>
<p>
    <a href="${escapeHTML(detailUrl)}">
        Xem sản phẩm tại ShareSell
    </a>
</p>
</body>
</html>`;

        return res.status(200).send(html);

    } catch (error) {
        const status = getErrorStatus(error);

        if (status === 500) {
            console.error("[AFFILIATE SHARE PREVIEW]", error);
        }

        return res.status(status).send(
            status === 404
                ? "Sản phẩm không tồn tại hoặc không khả dụng."
                : "Không thể tạo trang xem trước sản phẩm."
        );
    }
});


/* =====================================================
   PUBLIC: GET ACTIVE AFFILIATE POLICY
   Cho phép frontend đọc chính sách trước khi đăng ký.
===================================================== */

router.get("/policies/active", async (req, res) => {
    try {
        const policy = await applicationService.getActivePolicy();

        if (!policy) {
            throw new Error("AFFILIATE_POLICY_NOT_FOUND");
        }

        return res.json({
            success: true,
            policy
        });
    } catch (error) {
        return handleError(res, error);
    }
});
/* =====================================================
   AUTHENTICATED ROUTES
===================================================== */
router.use(auth);


/* =====================================================
   AFFILIATE APPLICATION - USER
===================================================== */

// SUBMIT APPLICATION
router.post("/applications", async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req);

        const result = await applicationService.createApplication(
            userId,
            req.body,
            {
                ipAddress: req.ip,
                userAgent: req.get("user-agent") || null
            }
        );

        return res.status(201).json({
            success: true,
            message: "Đã gửi hồ sơ đăng ký tiếp thị Affiliate",
            data: result
        });
    } catch (error) {
        return handleError(res, error);
    }
});

// GET MY APPLICATIONS
router.get("/applications/me", async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req);

        const applications = await applicationService.getMyApplications(
            userId
        );

        return res.json({
            success: true,
            applications
        });
    } catch (error) {
        return handleError(res, error);
    }
});


/* GET CURRENT USER AFFILIATE PERMISSIONS */

router.get("/permissions", async (req, res) => {
    try {
        const result =
            await contributorPermissionService.getUserPermissions(
                getAuthenticatedUserId(req)
            );

        return res.json({
            success: true,
            permissions: result.permissions,
            isSuperAdmin: result.isSuperAdmin,
            canCreateLink: result.permissions.includes(
                "affiliate.link.create"
            )
        });
    } catch (error) {
        return handleError(res, error);
    }
});

/* =====================================================
   MEMBER REWARD WALLET
   Lấy số dư Credits thực tế của User đăng nhập.
===================================================== */

router.get("/wallet/me", requireApprovedAffiliate, async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req);

        const [rows] = await db.execute(
            `SELECT
                user_id,
                balance,
                lifetime_earned,
                lifetime_spent,
                status
             FROM reward_wallets
             WHERE user_id = ?
             LIMIT 1`,
            [userId]
        );

        const wallet = rows[0] || null;

        return res.json({
            success: true,
            wallet: {
                userId,
                balance: wallet
                    ? minorToDecimal(decimalToMinor(wallet.balance))
                    : "0.00",
                lifetimeEarned: wallet
                    ? minorToDecimal(decimalToMinor(wallet.lifetime_earned))
                    : "0.00",
                lifetimeSpent: wallet
                    ? minorToDecimal(decimalToMinor(wallet.lifetime_spent))
                    : "0.00",
                status: wallet?.status || "active"
            }
        });
    } catch (error) {
        return handleError(res, error);
    }
});

/* CREATE SHARE LINK */

router.post(
    "/links", requireApprovedAffiliate,
    requireContributorPermission("affiliate.link.create"),
    async (req, res) => {
    try {
        const result = await trackingService.createLink(
            getAuthenticatedUserId(req),
            req.body.productId
        );

        return res.status(201).json({
            success: true,
            ...result
        });
    } catch (error) {
        return handleError(res, error);
    }
});

/* GET MY LINKS */

router.get("/links", requireApprovedAffiliate,
    async (req, res) => {
    try {
        const result = await trackingService.getLinks(
            getAuthenticatedUserId(req),
            req.query
        );

        return res.json({
            success: true,
            ...result
        });
    } catch (error) {
        return handleError(res, error);
    }
});

/* LEGACY CLICK API - KEEP COMPATIBILITY */

router.post(
    "/click",
    requireContributorPermission("affiliate.link.create"),
    async (req, res) => {
    try {
        const result = await trackingService.createClick(
            getAuthenticatedUserId(req),
            req.body.productId
        );

        return res.json({
            success: true,
            ...result
        });
    } catch (error) {
        return handleError(res, error);
    }
});

/* =====================================================
   MEMBER ORDERS
   Chỉ lấy đơn hàng thuộc link của thành viên đăng nhập.
===================================================== */


router.get("/orders", requireApprovedAffiliate, async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req);
        const { page, limit, offset } = pagination(req.query);

        const networkId = optionalPositiveId(
            req.query.networkId,
            "INVALID_AFFILIATE_NETWORK_ID"
        );

        const attributionStatus = optionalEnum(
            req.query.attributionStatus,
            ["pending", "matched", "unmatched", "verified"],
            "INVALID_AFFILIATE_ATTRIBUTION_STATUS"
        );

        const paymentStatus = optionalText(
            req.query.paymentStatus,
            "INVALID_AFFILIATE_PAYMENT_STATUS",
            80
        );

        const orderStatus = optionalText(
            req.query.orderStatus,
            "INVALID_AFFILIATE_ORDER_STATUS",
            80
        );

        const search = optionalText(req.query.search);

        // =====================================================
        // BASE CONDITIONS
        // Chỉ lấy đơn hàng được ghi nhận từ link của Member.
        // =====================================================

        const baseConditions = [
            `EXISTS (
                SELECT 1
                FROM affiliate_clicks member_click
                WHERE member_click.id = o.click_id
                  AND member_click.user_id = ?
            )`
        ];

        const baseParams = [userId];

        if (networkId) {
            baseConditions.push("o.network_id = ?");
            baseParams.push(networkId);
        }

        // =====================================================
        // FILTER CONDITIONS
        // =====================================================

        const conditions = [...baseConditions];
        const params = [...baseParams];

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
                o.product_name LIKE ?
                OR o.external_checkout_id LIKE ?
                OR o.external_sub_order_id LIKE ?
                OR o.product_external_id LIKE ?
                OR o.sku_external_id LIKE ?
            )`);

            const keyword = `%${search}%`;

            params.push(
                keyword,
                keyword,
                keyword,
                keyword,
                keyword
            );
        }

        const where = `WHERE ${conditions.join(" AND ")}`;
        const baseWhere = `WHERE ${baseConditions.join(" AND ")}`;

        // =====================================================
        // ORDER LIST
        // =====================================================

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
                o.validity,
                o.payment_status,
                o.payment_bill_period,
                o.attribution_status,
                o.imported_at,
                o.created_at
             FROM affiliate_orders o
             JOIN affiliate_networks n
                ON n.id = o.network_id
             ${where}
             ORDER BY o.conversion_time DESC, o.id DESC
             LIMIT ? OFFSET ?`,
            [...params, limit, offset]
        );

        // =====================================================
        // FILTERED COUNT
        // Tổng số đơn theo bộ lọc hiện tại.
        // =====================================================

        const [countRows] = await db.execute(
            `SELECT COUNT(*) AS total
             FROM affiliate_orders o
             ${where}`,
            params
        );

        // =====================================================
        // ORDER STATISTICS
        // Thống kê toàn bộ đơn hàng của Member.
        // Không phụ thuộc search/status filter/page.
        // Có áp dụng networkId nếu Member chọn mạng.
        // =====================================================

        const [statsRows] = await db.execute(
            `SELECT
                COUNT(*) AS total_orders,

                SUM(
                    CASE
                        WHEN LOWER(
                            COALESCE(o.attribution_status, '')
                        ) = 'pending'
                        THEN 1
                        ELSE 0
                    END
                ) AS pending_orders,

                SUM(
                    CASE
                        WHEN LOWER(
                            COALESCE(o.attribution_status, '')
                        ) IN ('matched', 'verified')
                        THEN 1
                        ELSE 0
                    END
                ) AS matched_orders

             FROM affiliate_orders o
             ${baseWhere}`,
            baseParams
        );

        // =====================================================
        // ORDER STATISTICS BY CURRENCY
        // Không cộng gộp các loại tiền tệ khác nhau.
        // =====================================================

        const [currencyRows] = await db.execute(
            `SELECT
                COALESCE(
                    NULLIF(TRIM(o.currency), ''),
                    'VND'
                ) AS currency,

                COUNT(*) AS order_count,

                SUM(
                    COALESCE(o.order_amount, 0)
                ) AS total_order_amount,

                SUM(
                    COALESCE(o.payout, 0)
                ) AS total_payout

             FROM affiliate_orders o
             ${baseWhere}

             GROUP BY COALESCE(
                NULLIF(TRIM(o.currency), ''),
                'VND'
             )

             ORDER BY currency`,
            baseParams
        );

        // =====================================================
        // NORMALIZE STATISTICS
        // =====================================================

        const total = Number(countRows[0]?.total || 0);
        const stats = statsRows[0] || {};

        // =====================================================
        // RESPONSE
        // =====================================================

        return res.json({
            success: true,

            orders: rows,

            stats: {
                totalOrders: Number(
                    stats.total_orders || 0
                ),

                pendingOrders: Number(
                    stats.pending_orders || 0
                ),

                matchedOrders: Number(
                    stats.matched_orders || 0
                ),

                byCurrency: currencyRows.map(row => ({
                    currency: row.currency,

                    orderCount: Number(
                        row.order_count || 0
                    ),

                    totalOrderAmount: minorToDecimal(
                        decimalToMinor(row.total_order_amount)
                    ),

                    totalPayout: minorToDecimal(
                        decimalToMinor(row.total_payout)
                    )
                }))
            },

            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        return handleError(res, error);
    }
});


/* =====================================================
   MEMBER COMMISSIONS
   Hiển thị hoa hồng Affiliate dưới dạng Credits.
===================================================== */


router.get("/commissions", requireApprovedAffiliate, async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req);
        const { page, limit, offset } = pagination(req.query);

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

        const search = optionalText(req.query.search);

        // =====================================================
        // BASE CONDITIONS
        // Chỉ lấy commission thuộc đơn hàng của Member.
        // =====================================================

        const baseConditions = [
            `EXISTS (
                SELECT 1
                FROM affiliate_orders member_order
                JOIN affiliate_clicks member_click
                    ON member_click.id = member_order.click_id
                WHERE member_order.id = c.order_id
                  AND member_click.user_id = ?
            )`
        ];

        const baseParams = [userId];

        if (networkId) {
            baseConditions.push("c.network_id = ?");
            baseParams.push(networkId);
        }

        // =====================================================
        // FILTER CONDITIONS
        // =====================================================

        const conditions = [...baseConditions];
        const params = [...baseParams];

        if (orderId) {
            conditions.push("c.order_id = ?");
            params.push(orderId);
        }

        if (eventType) {
            conditions.push("c.event_type = ?");
            params.push(eventType);
        }

        if (status) {
            conditions.push("c.status = ?");
            params.push(status);
        }

        if (search) {
            conditions.push(`(
                o.product_name LIKE ?
                OR o.external_checkout_id LIKE ?
                OR o.external_sub_order_id LIKE ?
            )`);

            const keyword = `%${search}%`;

            params.push(
                keyword,
                keyword,
                keyword
            );
        }

        const where = `WHERE ${conditions.join(" AND ")}`;
        const baseWhere = `WHERE ${baseConditions.join(" AND ")}`;

        // =====================================================
        // COMMISSION LIST
        // =====================================================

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
                o.order_status,
                o.payment_status,
                o.attribution_status,
                o.conversion_time,

                COALESCE((
                    SELECT SUM(rt.amount)
                    FROM reward_transactions rt
                    WHERE rt.reference_type = 'affiliate_commission'
                      AND CAST(rt.reference_id AS UNSIGNED) = c.id
                      AND rt.type = 'credit'
                      AND rt.source = 'affiliate'
                ), 0) AS credited_amount,

                COALESCE((
                    SELECT r.amount
                    FROM affiliate_credit_recoveries r
                    WHERE r.commission_id = c.id
                    LIMIT 1
                ), 0) AS recovery_amount,

                COALESCE((
                    SELECT r.recovered_amount
                    FROM affiliate_credit_recoveries r
                    WHERE r.commission_id = c.id
                    LIMIT 1
                ), 0) AS recovered_amount,

                (
                    SELECT r.status
                    FROM affiliate_credit_recoveries r
                    WHERE r.commission_id = c.id
                    LIMIT 1
                ) AS recovery_status,

                (
                    SELECT COUNT(*)
                    FROM reward_transactions rt
                    WHERE rt.reference_type = 'affiliate_commission'
                      AND CAST(rt.reference_id AS UNSIGNED) = c.id
                      AND rt.type = 'credit'
                      AND rt.source = 'affiliate'
                ) AS credited_transactions,

                (
                    SELECT COUNT(*)
                    FROM reward_transactions rt
                    WHERE rt.reference_type = 'affiliate_commission'
                      AND CAST(rt.reference_id AS UNSIGNED) = c.id
                      AND rt.type = 'reversal'
                      AND rt.source = 'affiliate'
                ) AS recovery_transactions

             FROM affiliate_commissions c

             JOIN affiliate_networks n
                ON n.id = c.network_id

             JOIN affiliate_orders o
                ON o.id = c.order_id

             ${where}

             ORDER BY c.created_at DESC, c.id DESC

             LIMIT ? OFFSET ?`,
            [...params, limit, offset]
        );

        // =====================================================
        // FILTERED COUNT
        // =====================================================

        const [countRows] = await db.execute(
            `SELECT COUNT(*) AS total
             FROM affiliate_commissions c
             JOIN affiliate_orders o
                ON o.id = c.order_id
             ${where}`,
            params
        );

        // =====================================================
        // STATISTICS
        // Thống kê toàn bộ commission của Member.
        // Không phụ thuộc search, status, orderId hoặc page.
        // Có áp dụng networkId nếu được chọn.
        // =====================================================

        const [statsRows] = await db.execute(
            `SELECT

                -- Credits thực tế đã cộng vào Wallet
                (
                    SELECT COALESCE(SUM(rt.amount), 0)
                    FROM reward_transactions rt
                    WHERE rt.user_id = ?
                      AND rt.source = 'affiliate'
                      AND rt.type = 'credit'
                      AND rt.reference_type = 'affiliate_commission'
                      AND EXISTS (
                          SELECT 1
                          FROM affiliate_commissions c
                          JOIN affiliate_orders o
                              ON o.id = c.order_id
                          JOIN affiliate_clicks ac
                              ON ac.id = o.click_id
                          WHERE c.id = CAST(rt.reference_id AS UNSIGNED)
                            AND ac.user_id = ?
                            AND (
                                ? IS NULL
                                OR c.network_id = ?
                            )
                      )
                ) AS credited_amount,

                -- Credits đã thu hồi
                (
                    SELECT COALESCE(SUM(rt.amount), 0)
                    FROM reward_transactions rt
                    WHERE rt.user_id = ?
                      AND rt.source = 'affiliate'
                      AND rt.type = 'reversal'
                      AND (
                          (
                              rt.reference_type = 'affiliate_commission'
                              AND EXISTS (
                                  SELECT 1
                                  FROM affiliate_commissions c
                                  JOIN affiliate_orders o
                                      ON o.id = c.order_id
                                  JOIN affiliate_clicks ac
                                      ON ac.id = o.click_id
                                  WHERE c.id = CAST(rt.reference_id AS UNSIGNED)
                                    AND ac.user_id = ?
                                    AND (
                                        ? IS NULL
                                        OR c.network_id = ?
                                    )
                              )
                          )
                          OR
                          (
                              rt.reference_type = 'affiliate_credit_recovery'
                              AND EXISTS (
                                  SELECT 1
                                  FROM affiliate_credit_recoveries ar
                                  WHERE ar.id = CAST(rt.reference_id AS UNSIGNED)
                                    AND ar.user_id = ?
                              )
                          )
                      )
                ) AS recovered_amount,

                -- Tổng số commission records
                (
                    SELECT COUNT(*)
                    FROM affiliate_commissions c
                    JOIN affiliate_orders o
                        ON o.id = c.order_id
                    ${baseWhere}
                ) AS total_records,

                -- Số đơn hàng đang chờ duyệt
                -- Đếm DISTINCT để không đếm trùng đơn.
                (
                    SELECT COUNT(DISTINCT
                        CASE
                            WHEN c.status = 'pending'
                             AND c.event_type IN ('commission', 'adjustment')
                            THEN c.order_id
                        END
                    )
                    FROM affiliate_commissions c
                    JOIN affiliate_orders o
                        ON o.id = c.order_id
                    ${baseWhere}
                ) AS pending_orders,

                -- Số đơn hàng đã xác nhận thành công
                (
                    SELECT COUNT(DISTINCT
                        CASE
                            WHEN c.status = 'confirmed'
                             AND c.event_type IN ('commission', 'adjustment')
                            THEN c.order_id
                        END
                    )
                    FROM affiliate_commissions c
                    JOIN affiliate_orders o
                        ON o.id = c.order_id
                    ${baseWhere}
                ) AS approved_orders,

                -- Hoa hồng đang chờ xử lý (VND)
                (
                    SELECT COALESCE(SUM(c.amount), 0)
                    FROM affiliate_commissions c
                    JOIN affiliate_orders o
                        ON o.id = c.order_id
                    ${baseWhere}
                      AND c.status = 'pending'
                      AND c.event_type IN ('commission', 'adjustment')
                      AND c.currency = 'VND'
                ) AS pending_amount

            `,
            [
                // credited_amount
                userId,
                userId,
                networkId,
                networkId,

                // recovered_amount
                userId,
                userId,
                networkId,
                networkId,
                userId,

                // total_records
                ...baseParams,

                // pending_orders
                ...baseParams,

                // approved_orders
                ...baseParams,

                // pending_amount
                ...baseParams
            ]
        );

        // =====================================================
        // NORMALIZE STATISTICS
        // =====================================================

        const stats = statsRows[0] || {};

        const total = Number(countRows[0]?.total || 0);

        const creditedAmount = decimalToMinor(
            stats.credited_amount
        );

        const recoveredAmount = decimalToMinor(
            stats.recovered_amount
        );

        const pendingAmount = decimalToMinor(
            stats.pending_amount
        );

        // =====================================================
        // RESPONSE
        // =====================================================

        return res.json({
            success: true,

            commissions: rows.map(row => ({
                ...row,

                creditedAmount: String(
                    row.credited_amount || 0
                ),

                recoveryAmount: String(
                    row.recovery_amount || 0
                ),

                recoveredAmount: String(
                    row.recovered_amount || 0
                ),

                recoveryStatus: row.recovery_status || null,

                creditedTransactions: Number(
                    row.credited_transactions || 0
                ),

                recoveryTransactions: Number(
                    row.recovery_transactions || 0
                )
            })),

            stats: {
                totalRecords: Number(
                    stats.total_records || 0
                ),

                // Tổng Credits hoa hồng đã cộng thực tế
                totalCommissionAmount: minorToDecimal(
                    creditedAmount
                ),

                creditedAmount: minorToDecimal(
                    creditedAmount
                ),

                recoveredAmount: minorToDecimal(
                    recoveredAmount
                ),

                netCredits: minorToDecimal(
                    creditedAmount - recoveredAmount
                ),

                pendingAmount: minorToDecimal(
                    pendingAmount
                ),

                // Số đơn hàng, không phải số tiền
                pendingOrders: Number(
                    stats.pending_orders || 0
                ),

                approvedOrders: Number(
                    stats.approved_orders || 0
                )
            },

            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            }
        });

    } catch (error) {
        return handleError(res, error);
    }
});


module.exports = router;

