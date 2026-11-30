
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

    if (!externalSku || !internalSku) return true;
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
    ).toLowerCase();

    if (metadata === "date_only" || metadata === "datetime") {
        return metadata;
    }

    // Hỗ trợ các bản ghi cũ chưa có metadata.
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

        if (/^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}/.test(raw)) {
            return "datetime";
        }
    }

    return "datetime";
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
        /^(\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}(?::\d{2})?)/
    );

    if (!match) return null;

    const parts = match[1].split(" ");
    const time = parts[1].split(":");

    return `${parts[0]} ${time[0].padStart(2, "0")}:${time[1]}:${(time[2] || "00").padStart(2, "0")}`;
}

function validateClickTime(order, click) {
    if (!order.conversion_time || !click.clicked_at) {
        throw new Error("AFFILIATE_CLICK_TIME_INVALID");
    }

    const precision = getConversionTimePrecision(order);

    const conversionDate = normalizeDatePart(order.conversion_time);
    const clickDate = normalizeDatePart(click.clicked_at);

    if (!conversionDate || !clickDate) {
        throw new Error("AFFILIATE_CLICK_TIME_INVALID");
    }

    if (precision === "date_only") {
        if (clickDate < conversionDate) return true;

        if (clickDate > conversionDate) {
            throw new Error("AFFILIATE_CLICK_TIME_INVALID");
        }

        // Cùng ngày nhưng Conversion Report không có giờ.
        // Không đủ dữ liệu để chứng minh Click xảy ra trước Conversion.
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

        // 1. Lock đơn hàng để tránh attribution đồng thời.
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

        // 2. Sub ID 1 là khóa attribution chính.
        if (
            String(order.sub_id_1 || "").trim().toLowerCase() !== clickCode
        ) {
            throw new Error("AFFILIATE_SUB_ID_1_MISMATCH");
        }

        // 3. Tìm và khóa click.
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

        // 4. Kiểm tra network.
        if (
            String(order.network_id) !== String(click.network_id)
        ) {
            throw new Error("AFFILIATE_NETWORK_MISMATCH");
        }

        if (click.network_code !== "lazada") {
            throw new Error("AFFILIATE_NETWORK_MISMATCH");
        }

        // 5. Đối chiếu Sub ID 3 với user_id.
        const subId3 = normalizeSubId(order.sub_id_3);

        if (subId3 && subId3 !== `u${click.user_id}`) {
            throw new Error("AFFILIATE_SUB_ID_3_MISMATCH");
        }

        // 6. Đối chiếu Sub ID 4 với product_id.
        const subId4 = normalizeSubId(order.sub_id_4);

        if (subId4 && subId4 !== `p${click.product_id}`) {
            throw new Error("AFFILIATE_SUB_ID_4_MISMATCH");
        }

        // 7. Đối chiếu Product ID và SKU.
        const [productRows] = await conn.execute(
            `SELECT product_id, sku_id
             FROM affiliate_products
             WHERE id = ?
               AND network_id = ?
             LIMIT 1`,
            [click.product_id, click.network_id]
        );

        if (productRows.length) {
            const product = productRows[0];

            if (
                order.product_external_id &&
                product.product_id &&
                String(order.product_external_id) !==
                    String(product.product_id)
            ) {
                throw new Error("AFFILIATE_PRODUCT_MISMATCH");
            }

            if (
                !isSkuMatch(
                    order.sku_external_id,
                    product.sku_id
                )
            ) {
                throw new Error("AFFILIATE_SKU_MISMATCH");
            }
        }

        // 8. Kiểm tra thời gian theo độ chính xác Conversion Time.
        validateClickTime(order, click);

        // 9. Không cho phép đổi click đã được gán.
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
                    userId: String(click.user_id),
                    attributionStatus: "verified"
                };
            }
        }

        if (click.attribution_status === "unmatched") {
            throw new Error("AFFILIATE_CLICK_NOT_ELIGIBLE");
        }

        // 10. Cập nhật attribution.
        await conn.execute(
            `UPDATE affiliate_orders
             SET click_id = ?,
                 attribution_status = 'verified',
                 updated_at = NOW()
             WHERE id = ?`,
            [click.id, order.id]
        );

        await conn.execute(
            `UPDATE affiliate_clicks
             SET attribution_status = 'verified'
             WHERE id = ?`,
            [click.id]
        );

        // 11. Audit trong cùng transaction.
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
            userId: String(click.user_id),
            attributionStatus: "verified"
        };
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}

module.exports = {
    matchOrderToClick
};
