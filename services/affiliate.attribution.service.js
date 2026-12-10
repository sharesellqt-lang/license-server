
"use strict";

const crypto = require("crypto");
const db = require("../db");

// =====================================================
// HELPERS
// =====================================================

function positiveId(value, errorCode = "INVALID_AFFILIATE_ID") {
    const id = Number(value);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(errorCode);
    }

    return id;
}

function normalizeClickCode(value) {
    const code = String(value || "").trim().toLowerCase();

    if (!/^[a-f0-9]{32}$/.test(code)) {
        return null;
    }

    return code;
}

function normalizeSubId(value) {
    if (value === undefined || value === null) {
        return "";
    }

    return String(value).trim();
}


function normalizeSkuForMatch(value) {
    return String(value || "")
        .trim()
        .toUpperCase()
        .replace(/\s+/g, "");
}

function isSkuMatch(orderSku, productSku) {
    const orderValue = normalizeSkuForMatch(orderSku);
    const productValue = normalizeSkuForMatch(productSku);

    // Không đủ dữ liệu SKU thì không dùng SKU để loại attribution.
    if (!orderValue || !productValue) {
        return true;
    }

    // Khớp chính xác.
    if (orderValue === productValue) {
        return true;
    }

    // Lazada: PRODUCTID_VNAMZ-SKUID
    // Ví dụ: 3265921476_VNAMZ-15767256514
    const lazadaMatch = orderValue.match(
        /^\d+_VNAMZ-(\d+)$/
    );

    if (lazadaMatch) {
        return lazadaMatch[1] === productValue;
    }

    // Trường hợp dữ liệu đảo chiều.
    const reverseLazadaMatch = productValue.match(
        /^\d+_VNAMZ-(\d+)$/
    );

    if (reverseLazadaMatch) {
        return reverseLazadaMatch[1] === orderValue;
    }

    return false;
}


function parseRawData(value) {
    if (!value) return {};

    if (typeof value === "object" && !Buffer.isBuffer(value)) {
        return value;
    }

    try {
        const parsed = JSON.parse(String(value));

        return parsed && typeof parsed === "object"
            ? parsed
            : {};
    } catch {
        return {};
    }
}

// =====================================================
// CONVERSION TIME
// =====================================================

function getConversionTimePrecision(order) {
    const rawData = parseRawData(order.raw_data);

    const explicitPrecision = String(
        rawData.__conversionTimePrecision || ""
    ).trim().toLowerCase();

    if (
        explicitPrecision === "date" ||
        explicitPrecision === "datetime"
    ) {
        return explicitPrecision;
    }

    const value = String(order.conversion_time || "").trim();

    if (!value) {
        return "unknown";
    }

    // YYYY-MM-DD hoặc YYYY/MM/DD
    if (/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(value)) {
        return "date";
    }

    return "datetime";
}


function normalizeDatePart(value) {
    if (!value) return null;

    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) return null;

        const year = value.getFullYear();
        const month = String(value.getMonth() + 1).padStart(2, "0");
        const day = String(value.getDate()).padStart(2, "0");

        return `${year}-${month}-${day}`;
    }

    const text = String(value).trim();

    if (!text) return null;

    // MySQL DATETIME: YYYY-MM-DD HH:mm:ss
    const mysqlMatch = text.match(
        /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/
    );

    if (mysqlMatch) {
        const year = Number(mysqlMatch[1]);
        const month = Number(mysqlMatch[2]);
        const day = Number(mysqlMatch[3]);

        const date = new Date(Date.UTC(year, month - 1, day));

        if (
            date.getUTCFullYear() !== year ||
            date.getUTCMonth() + 1 !== month ||
            date.getUTCDate() !== day
        ) {
            return null;
        }

        return [
            String(year).padStart(4, "0"),
            String(month).padStart(2, "0"),
            String(day).padStart(2, "0")
        ].join("-");
    }

    // YYYY-MM-DD hoặc YYYY/MM/DD
    const dateMatch = text.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/);

    if (dateMatch) {
        const year = Number(dateMatch[1]);
        const month = Number(dateMatch[2]);
        const day = Number(dateMatch[3]);

        const date = new Date(Date.UTC(year, month - 1, day));

        if (
            date.getUTCFullYear() !== year ||
            date.getUTCMonth() + 1 !== month ||
            date.getUTCDate() !== day
        ) {
            return null;
        }

        return [
            String(year).padStart(4, "0"),
            String(month).padStart(2, "0"),
            String(day).padStart(2, "0")
        ].join("-");
    }

    return null;
}


function normalizeDateTime(value) {
    if (!value) return null;

    if (value instanceof Date) {
        const timestamp = value.getTime();

        return Number.isNaN(timestamp)
            ? null
            : timestamp;
    }

    const text = String(value).trim();

    if (!text) return null;

    // MySQL DATETIME: YYYY-MM-DD HH:mm:ss
    const mysqlMatch = text.match(
        /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/
    );

    if (mysqlMatch) {
        const [
            ,
            year,
            month,
            day,
            hour,
            minute,
            second,
            fraction
        ] = mysqlMatch;

        const timestamp = Date.UTC(
            Number(year),
            Number(month) - 1,
            Number(day),
            Number(hour),
            Number(minute),
            Number(second),
            Number(String(fraction || "0").padEnd(3, "0").slice(0, 3))
        );

        const check = new Date(timestamp);

        if (
            check.getUTCFullYear() !== Number(year) ||
            check.getUTCMonth() + 1 !== Number(month) ||
            check.getUTCDate() !== Number(day) ||
            check.getUTCHours() !== Number(hour) ||
            check.getUTCMinutes() !== Number(minute) ||
            check.getUTCSeconds() !== Number(second)
        ) {
            return null;
        }

        return timestamp;
    }

    const parsed = Date.parse(text);

    return Number.isNaN(parsed) ? null : parsed;
}

// =====================================================
// CLICK TIME VALIDATION
// =====================================================

function getOriginalClickTime(click) {
    const candidates = [
        click.first_clicked_at,
        click.clicked_at
    ]
        .filter(Boolean)
        .map(value => ({
            value,
            timestamp: normalizeDateTime(value)
        }))
        .filter(item => item.timestamp !== null)
        .sort((a, b) => a.timestamp - b.timestamp);

    return candidates.length
        ? candidates[0].value
        : null;
}

function validateClickTime(order, click) {
    const clickTime = getOriginalClickTime(click);

    if (!clickTime) {
        throw new Error("AFFILIATE_CLICK_TIME_MISSING");
    }

    const precision = getConversionTimePrecision(order);

    if (precision === "unknown") {
        throw new Error("AFFILIATE_CONVERSION_TIME_PRECISION_UNKNOWN");
    }

    const conversionValue = String(
        order.conversion_time || ""
    ).trim();

    if (!conversionValue) {
        throw new Error("AFFILIATE_CONVERSION_TIME_MISSING");
    }

    const clickTimestamp = normalizeDateTime(clickTime);

    if (clickTimestamp === null) {
        throw new Error("AFFILIATE_CLICK_TIME_INVALID");
    }

    if (precision === "date") {
        const clickDate = normalizeDatePart(clickTime);
        const conversionDate = normalizeDatePart(conversionValue);

        if (!clickDate || !conversionDate) {
            throw new Error("AFFILIATE_CONVERSION_TIME_INVALID");
        }

        // Với Conversion chỉ có ngày:
        // Click phải xảy ra trước ngày Conversion.
        // Click cùng ngày không đủ dữ liệu để xác định thứ tự.
        if (clickDate >= conversionDate) {
            throw new Error(
                clickDate === conversionDate
                    ? "AFFILIATE_CLICK_TIME_AMBIGUOUS"
                    : "AFFILIATE_CLICK_AFTER_CONVERSION"
            );
        }

        return true;
    }

    const conversionTimestamp = normalizeDateTime(conversionValue);

    if (conversionTimestamp === null) {
        throw new Error("AFFILIATE_CONVERSION_TIME_INVALID");
    }

    if (clickTimestamp > conversionTimestamp) {
        throw new Error("AFFILIATE_CLICK_AFTER_CONVERSION");
    }

    return true;
}

// =====================================================
// ATTRIBUTION
// =====================================================

async function matchOrderToClick(
    orderId,
    clickCode,
    actorUserId,
    audit = {}
) {
    orderId = positiveId(
        orderId,
        "INVALID_COMMISSION_ORDER_ID"
    );

    actorUserId = positiveId(
        actorUserId,
        "INVALID_USER_ID"
    );

    clickCode = normalizeClickCode(clickCode);

    if (!clickCode) {
        throw new Error("INVALID_AFFILIATE_CLICK_CODE");
    }

    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        // -------------------------------------------------
        // 1. LOCK ORDER
        // -------------------------------------------------

        const [orderRows] = await connection.execute(
            `SELECT
                o.*,
                n.code AS network_code
             FROM affiliate_orders o
             JOIN affiliate_networks n
                ON n.id = o.network_id
             WHERE o.id = ?
             LIMIT 1
             FOR UPDATE`,
            [orderId]
        );

        if (!orderRows.length) {
            throw new Error("AFFILIATE_ORDER_NOT_FOUND");
        }

        const order = orderRows[0];

        // -------------------------------------------------
        // 2. VALIDATE SUB ID 1
        // -------------------------------------------------

        const subId1 = normalizeSubId(order.sub_id_1);

        if (!subId1) {
            throw new Error("AFFILIATE_SUB_ID1_MISSING");
        }

        if (subId1 !== clickCode) {
            throw new Error("AFFILIATE_CLICK_CODE_MISMATCH");
        }

        // -------------------------------------------------
        // 3. LOCK CLICK
        // -------------------------------------------------

        const [clickRows] = await connection.execute(
            `SELECT
                c.*,
                n.code AS click_network_code,
                n.status AS network_status
             FROM affiliate_clicks c
             JOIN affiliate_networks n
                ON n.id = c.network_id
             WHERE c.click_code = ?
             LIMIT 1
             FOR UPDATE`,
            [clickCode]
        );

        if (!clickRows.length) {
            throw new Error("AFFILIATE_CLICK_NOT_FOUND");
        }

        const click = clickRows[0];

        // -------------------------------------------------
        // 4. VALIDATE NETWORK
        // -------------------------------------------------

        if (
            Number(click.network_id) !== Number(order.network_id) ||
            click.click_network_code !== order.network_code
        ) {
            throw new Error("AFFILIATE_NETWORK_MISMATCH");
        }

        if (click.click_network_code !== "lazada") {
            throw new Error("UNSUPPORTED_AFFILIATE_NETWORK");
        }

        if (click.network_status !== "active") {
            throw new Error("AFFILIATE_NETWORK_INACTIVE");
        }

        // -------------------------------------------------
        // 5. VALIDATE SUB ID 3 - USER
        // -------------------------------------------------

        const subId3 = normalizeSubId(order.sub_id3);
        const expectedUserSubId = `u${click.user_id}`;

        if (subId3 && subId3 !== expectedUserSubId) {
            throw new Error("AFFILIATE_USER_SUB_ID_MISMATCH");
        }

        // -------------------------------------------------
        // 6. VALIDATE SUB ID 4 - PRODUCT
        // -------------------------------------------------

        const subId4 = normalizeSubId(order.sub_id4);
        const expectedProductSubId = `p${click.product_id}`;

        if (subId4 && subId4 !== expectedProductSubId) {
            throw new Error("AFFILIATE_PRODUCT_SUB_ID_MISMATCH");
        }

        // -------------------------------------------------
        // 7. VALIDATE PRODUCT
        // -------------------------------------------------

        const [productRows] = await connection.execute(
            `SELECT
                id,
                product_id,
                sku_id,
                network_id
             FROM affiliate_products
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [click.product_id]
        );

        if (!productRows.length) {
            throw new Error("AFFILIATE_PRODUCT_NOT_FOUND");
        }

        const product = productRows[0];

        if (
            Number(product.network_id) !== Number(order.network_id)
        ) {
            throw new Error("AFFILIATE_PRODUCT_NETWORK_MISMATCH");
        }

        // -------------------------------------------------
        // 8. VALIDATE EXTERNAL PRODUCT ID
        // -------------------------------------------------

        const orderProductId = String(
            order.product_external_id || ""
        ).trim();

        const expectedProductId = String(
            product.product_id || ""
        ).trim();

        if (
            !orderProductId ||
            !expectedProductId ||
            orderProductId !== expectedProductId
        ) {
            throw new Error("AFFILIATE_PRODUCT_ID_MISMATCH");
        }

        // -------------------------------------------------
        // 9. VALIDATE SKU
        // -------------------------------------------------

        if (
            !isSkuMatch(
                order.sku_external_id,
                product.sku_id
            )
        ) {
            throw new Error("AFFILIATE_SKU_MISMATCH");
        }

        // -------------------------------------------------
        // 10. VALIDATE ORIGINAL CLICK TIME
        // -------------------------------------------------

        // first_clicked_at không bị ghi đè khi người dùng
        // nhấn lại link. Vì vậy Attribution không bị sai
        // do clicked_at thay đổi ở các lượt nhấn sau.
        validateClickTime(order, click);

        // -------------------------------------------------
        // 11. CHECK EXISTING ATTRIBUTION
        // -------------------------------------------------

        if (order.click_id) {
            if (Number(order.click_id) !== Number(click.id)) {
                throw new Error(
                    "AFFILIATE_ORDER_ALREADY_ATTRIBUTED"
                );
            }

            if (order.attribution_status === "verified") {
                await connection.commit();

                return {
                    success: true,
                    alreadyVerified: true,
                    orderId: order.id,
                    clickId: click.id,
                    userId: click.user_id,
                    productId: click.product_id,
                    firstClickedAt: click.first_clicked_at || click.clicked_at
                };
            }
        }

        if (click.attribution_status === "unmatched") {
            throw new Error("AFFILIATE_CLICK_NOT_ELIGIBLE");
        }

        // -------------------------------------------------
        // 12. UPDATE ORDER
        // -------------------------------------------------

        await connection.execute(
            `UPDATE affiliate_orders
             SET
                click_id = ?,
                attribution_status = 'verified',
                updated_at = NOW()
             WHERE id = ?`,
            [
                click.id,
                order.id
            ]
        );

        // -------------------------------------------------
        // 12.1. UPDATE CLICK ATTRIBUTION
        // -------------------------------------------------

        await connection.execute(
            `UPDATE affiliate_clicks
            SET attribution_status = 'verified'
            WHERE id = ?
            AND user_id = ?
            AND product_id = ?
            AND network_id = ?
            AND attribution_status IN ('pending', 'matched', 'verified')`,
            [
                click.id,
                click.user_id,
                click.product_id,
                click.network_id
            ]
        );

        // -------------------------------------------------
        // 13. AUDIT
        // -------------------------------------------------

        const auditId = crypto.randomUUID();

        await connection.execute(
            `INSERT INTO affiliate_attribution_audits (
                audit_id,
                order_id,
                click_id,
                user_id,
                actor_user_id,
                action,
                old_attribution_status,
                new_attribution_status,
                ip_address,
                user_agent,
                note,
                created_at
            ) VALUES (?, ?, ?, ?, ?, 'manual_match', ?, 'verified', ?, ?, ?, NOW())`,
            [
                auditId,
                order.id,
                click.id,
                click.user_id,
                actorUserId,
                order.attribution_status || null,
                audit.ipAddress || null,
                audit.userAgent
                    ? String(audit.userAgent).slice(0, 500)
                    : null,
                audit.note || null
            ]
        );

        await connection.commit();

        return {
            success: true,
            alreadyVerified: false,
            orderId: order.id,
            clickId: click.id,
            userId: click.user_id,
            productId: click.product_id,
            firstClickedAt: click.first_clicked_at || click.clicked_at
        };

    } catch (error) {
        try {
            await connection.rollback();
        } catch (rollbackError) {
            console.error(
                "[AFFILIATE ATTRIBUTION ROLLBACK]",
                rollbackError
            );
        }

        throw error;

    } finally {
        connection.release();
    }
}

module.exports = {
    matchOrderToClick,
    normalizeClickCode,
    normalizeSkuForMatch,
    isSkuMatch,
    getConversionTimePrecision,
    validateClickTime
};
