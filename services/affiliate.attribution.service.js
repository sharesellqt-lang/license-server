
"use strict";

const db = require("../db");
const { writeAudit } = require("./contributor.audit.service");

function positiveId(value, error = "INVALID_AFFILIATE_ORDER_ID") {
    const id = String(value ?? "").trim();

    if (!/^[1-9]\d*$/.test(id)) {
        throw new Error(error);
    }

    return id;
}

function normalizeClickCode(value) {
    const code = String(value || "").trim();

    if (!/^[a-f0-9]{32}$/i.test(code)) {
        throw new Error("INVALID_AFFILIATE_CLICK_CODE");
    }

    return code.toLowerCase();
}

function normalizeSubId(value) {
    const result = String(value ?? "").trim();
    return result && result !== "-" ? result : null;
}

function normalizeSkuForMatch(value) {
    const sku = String(value ?? "").trim().toLowerCase();

    if (!sku || sku === "-") return null;

    return sku;
}

function isSkuMatch(orderSku, registeredSku) {
    const externalSku = normalizeSkuForMatch(orderSku);
    const internalSku = normalizeSkuForMatch(registeredSku);

    if (!externalSku || !internalSku) return null;
    if (externalSku === internalSku) return true;

    const suffix = externalSku.split("-").pop();

    return suffix === internalSku;
}

function parseRawData(value) {
    if (!value) return {};

    if (typeof value === "object") return value;

    try {
        const parsed = JSON.parse(String(value));
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
}

function getConversionTimePrecision(order) {
    const rawData = parseRawData(order.raw_data);

    const metadata = String(
        rawData.__conversionTimePrecision || ""
    ).trim().toLowerCase();

    if (metadata === "date_only" || metadata === "datetime") {
        return metadata;
    }

    if (metadata === "unknown") {
        return "unknown";
    }

    for (const [key, value] of Object.entries(rawData)) {
        const normalizedKey = String(key)
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .replace(/[^a-z0-9]/g, "");

        if (normalizedKey !== "conversiontime") continue;

        const raw = String(value ?? "").trim();

        if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            return "date_only";
        }

        if (/^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2})?$/.test(raw)) {
            return "datetime";
        }

        return "unknown";
    }

    // Không có dữ liệu gốc để xác định độ chính xác.
    return "unknown";
}
function normalizeDatePart(value) {
    if (!value) return null;

    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) return null;

        const pad = n => String(n).padStart(2, "0");

        return [
            value.getFullYear(),
            pad(value.getMonth() + 1),
            pad(value.getDate())
        ].join("-");
    }

    const result = String(value).trim().replace("T", " ");
    const match = result.match(/^(\d{4}-\d{2}-\d{2})/);

    return match ? match[1] : null;
}

function normalizeDateTime(value) {
    if (!value) return null;

    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) return null;

        const pad = n => String(n).padStart(2, "0");

        return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
    }

    const result = String(value).trim().replace("T", " ");

    const match = result.match(
        /^(\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}(?::\d{2})?)$/
    );

    if (!match) return null;

    const parts = match[1].split(" ");
    const time = parts[1].split(":");

    return `${parts[0]} ${time[0].padStart(2, "0")}:${time[1]}:${(time[2] || "00").padStart(2, "0")}`;
}

function validateClickTime(order, click) {
    if (!order.conversion_time) {
        throw new Error("AFFILIATE_CONVERSION_TIME_MISSING");
    }

    if (!click.clicked_at) {
        throw new Error("AFFILIATE_CLICK_TIME_MISSING");
    }

    const precision = getConversionTimePrecision(order);

    if (precision === "unknown") {
        throw new Error("AFFILIATE_CONVERSION_TIME_PRECISION_UNKNOWN");
    }

    const conversionDate = normalizeDatePart(order.conversion_time);
    const clickDate = normalizeDatePart(click.clicked_at);

    if (!conversionDate || !clickDate) {
        throw new Error("AFFILIATE_CLICK_TIME_INVALID");
    }

    if (precision === "date_only") {
        if (clickDate < conversionDate) {
            return true;
        }

        if (clickDate > conversionDate) {
            throw new Error("AFFILIATE_CLICK_TIME_INVALID");
        }

        throw new Error("AFFILIATE_CLICK_TIME_AMBIGUOUS");
    }

    const conversionTime = normalizeDateTime(order.conversion_time);
    const clickTime = normalizeDateTime(click.clicked_at);

    if (!conversionTime || !clickTime) {
        throw new Error("AFFILIATE_CLICK_TIME_INVALID");
    }

    if (clickTime > conversionTime) {
        throw new Error("AFFILIATE_CLICK_TIME_INVALID");
    }

    return true;
}

async function matchOrderToClick(orderId, clickCode, actorUserId, audit = {}) {
    orderId = positiveId(orderId);
    clickCode = normalizeClickCode(clickCode);

    actorUserId = actorUserId == null || actorUserId === ""
        ? null
        : positiveId(actorUserId, "INVALID_ACTOR_USER_ID");

    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        // 1. Lock đơn hàng.
        const [orderRows] = await conn.execute(
            `SELECT *
             FROM affiliate_orders
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [orderId]
        );

        if (!orderRows.length) {
            throw new Error("AFFILIATE_ORDER_NOT_FOUND");
        }

        const order = orderRows[0];

        // 2. Sub ID 1 là khóa Attribution chính.
        if (
            String(order.sub_id_1 || "").trim().toLowerCase() !== clickCode
        ) {
            throw new Error("AFFILIATE_SUB_ID_1_MISMATCH");
        }

        // 3. Tìm và khóa Click.
        const [clickRows] = await conn.execute(
            `SELECT
                c.*,
                n.code AS network_code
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

        // 4. Xác minh Network.
        if (
            String(order.network_id) !== String(click.network_id) ||
            click.network_code !== "lazada"
        ) {
            throw new Error("AFFILIATE_NETWORK_MISMATCH");
        }

        // 5. Sub ID 3 nếu được cung cấp phải khớp User.
        const subId3 = normalizeSubId(order.sub_id_3);
        const subId3Status = subId3 ? "matched" : "not_provided";

        if (subId3 && subId3 !== `u${click.user_id}`) {
            throw new Error("AFFILIATE_SUB_ID_3_MISMATCH");
        }

        // 6. Sub ID 4 nếu được cung cấp phải khớp Product nội bộ.
        const subId4 = normalizeSubId(order.sub_id_4);
        const subId4Status = subId4 ? "matched" : "not_provided";

        if (subId4 && subId4 !== `p${click.product_id}`) {
            throw new Error("AFFILIATE_SUB_ID_4_MISMATCH");
        }

        // 7. Bắt buộc tìm được Product đã đăng ký.
        const [productRows] = await conn.execute(
            `SELECT
                id,
                network_id,
                product_id,
                sku_id,
                status
             FROM affiliate_products
             WHERE id = ?
               AND network_id = ?
             LIMIT 1
             FOR UPDATE`,
            [click.product_id, click.network_id]
        );

        if (!productRows.length) {
            throw new Error("AFFILIATE_PRODUCT_NOT_FOUND");
        }

        const product = productRows[0];

        // 8. Conversion Report phải có Product ID để đối chiếu.
        const orderProductId = normalizeSubId(
            order.product_external_id
        );

        const registeredProductId = normalizeSubId(
            product.product_id
        );

        if (!orderProductId || !registeredProductId) {
            throw new Error("AFFILIATE_ORDER_PRODUCT_ID_MISSING");
        }

        if (orderProductId !== registeredProductId) {
            throw new Error("AFFILIATE_PRODUCT_MISMATCH");
        }

        // 9. SKU: phân biệt matched, mismatch và not_provided.
        const skuMatch = isSkuMatch(
            order.sku_external_id,
            product.sku_id
        );

        if (skuMatch === false) {
            throw new Error("AFFILIATE_SKU_MISMATCH");
        }

        const skuStatus = skuMatch === true
            ? "matched"
            : "not_provided";

        // 10. Xác minh thời gian Click.
        validateClickTime(order, click);

        // 11. Không cho phép đổi Click đã được gán.
        if (order.click_id) {
            if (String(order.click_id) !== String(click.id)) {
                throw new Error("AFFILIATE_ORDER_ALREADY_ATTRIBUTED");
            }

            if (order.attribution_status === "verified") {
                await conn.commit();

                return {
                    success: true,
                    alreadyVerified: true,
                    orderId: String(order.id),
                    clickId: String(click.id),
                    clickCode: click.click_code,
                    userId: String(click.user_id),
                    productId: String(click.product_id),
                    attributionStatus: "verified",
                    verification: {
                        network: "matched",
                        clickCode: "matched",
                        user: "matched",
                        subId3: subId3Status,
                        product: "matched",
                        subId4: subId4Status,
                        sku: skuStatus,
                        clickTime: "matched"
                    }
                };
            }
        }

        if (click.attribution_status === "unmatched") {
            throw new Error("AFFILIATE_CLICK_NOT_ELIGIBLE");
        }

        const verification = {
            network: "matched",
            clickCode: "matched",
            user: "matched",
            subId3: subId3Status,
            product: "matched",
            subId4: subId4Status,
            sku: skuStatus,
            clickTime: "matched"
        };

        // 12. Chỉ cập nhật trạng thái của đơn hàng.
        // Không thay đổi attribution_status của Click:
        // một Click có thể phát sinh nhiều đơn hàng.
        await conn.execute(
            `UPDATE affiliate_orders
             SET click_id = ?,
                 attribution_status = 'verified',
                 updated_at = NOW()
             WHERE id = ?`,
            [click.id, order.id]
        );

        // 13. Audit trong cùng transaction.
        await writeAudit(conn, {
            actorUserId,
            targetUserId: click.user_id,
            action: "affiliate_order.attributed",
            entityType: "affiliate_order",
            entityId: order.id,
            oldData: {
                clickId: order.click_id,
                attributionStatus: order.attribution_status
            },
            newData: {
                clickId: click.id,
                clickCode: click.click_code,
                userId: click.user_id,
                productId: click.product_id,
                productExternalId: product.product_id,
                skuExternalId: order.sku_external_id || null,
                verification,
                attributionStatus: "verified",
                source: actorUserId ? "admin" : "system"
            },
            ipAddress: audit.ipAddress ?? null,
            userAgent: audit.userAgent ?? null
        });

        await conn.commit();

        return {
            success: true,
            alreadyVerified: false,
            orderId: String(order.id),
            clickId: String(click.id),
            clickCode: click.click_code,
            userId: String(click.user_id),
            productId: String(click.product_id),
            attributionStatus: "verified",
            verification
        };
    } catch (error) {
        try {
            await conn.rollback();
        } catch (rollbackError) {
            error.rollbackError = rollbackError.message;
        }

        throw error;
    } finally {
        conn.release();
    }
}

module.exports = {
    matchOrderToClick
};
