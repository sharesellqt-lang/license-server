
"use strict";

const crypto = require("crypto");
const db = require("../db");

function normalizeKey(value) {
    return String(value || "")
        .trim()
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/[^a-z0-9]/g, "");
}

function normalizeRow(row = {}) {
    const result = {};

    for (const [key, value] of Object.entries(row)) {
        result[normalizeKey(key)] = value;
    }

    return result;
}

function pick(row, ...keys) {
    for (const key of keys) {
        const value = row[normalizeKey(key)];

        if (
            value !== undefined &&
            value !== null &&
            String(value).trim() !== ""
        ) {
            return value;
        }
    }

    return null;
}

function text(value, maxLength = 500) {
    if (value == null) return null;

    const result = String(value).trim();

    if (!result || ["-", "—", "N/A", "NULL"].includes(result.toUpperCase())) {
        return null;
    }

    return result.slice(0, maxLength) || null;
}

// Giữ tiền dưới dạng chuỗi decimal để MySQL xử lý chính xác.

function decimal(value) {
    if (value == null || value === "") return null;

    let raw = String(value)
        .trim()
        .replace(/[^\d,.-]/g, "");

    if (!raw || !/\d/.test(raw)) return null;

    const negative = raw.startsWith("-");
    raw = raw.replace(/-/g, "");

    const lastDot = raw.lastIndexOf(".");
    const lastComma = raw.lastIndexOf(",");

    if (lastDot !== -1 && lastComma !== -1) {
        // Dấu xuất hiện cuối cùng là dấu thập phân.
        if (lastDot > lastComma) {
            raw = raw.replace(/,/g, "");
        } else {
            raw = raw.replace(/\./g, "").replace(",", ".");
        }
    } else if (lastComma !== -1) {
        const parts = raw.split(",");

        if (
            parts.length === 2 &&
            parts[1].length >= 1 &&
            parts[1].length <= 2
        ) {
            raw = parts[0] + "." + parts[1];
        } else {
            raw = raw.replace(/,/g, "");
        }
    } else if (lastDot !== -1) {
        const parts = raw.split(".");

        if (
            parts.length > 2 ||
            (parts.length === 2 && parts[1].length > 2)
        ) {
            raw = raw.replace(/\./g, "");
        }
    }

    if (!/^\d+(\.\d+)?$/.test(raw)) return null;

    const normalized = raw.replace(/^0+(?=\d)/, "");

    return (negative ? "-" : "") + normalized;
}

function adjustmentDecimal(value) {
    if (value == null || value === "") {
        return null;
    }

    const raw = String(value).trim();

    if (!raw) {
        return null;
    }

    // Loại bỏ tên tiền tệ và ký hiệu tiền tệ phổ biến.
    const cleaned = raw
        .replace(/\b(VND|USD|EUR|CNY|JPY)\b/gi, "")
        .replace(/[₫$€£¥]/g, "")
        .trim();

    // Nếu còn chữ hoặc ký tự không thuộc định dạng số,
    // đây là nội dung mô tả chứ không phải số tiền.
    if (!/^-?[\d.,\s]+$/.test(cleaned)) {
        return null;
    }

    return decimal(cleaned);
}

// Giữ thời gian địa phương trong file, không tự chuyển sang UTC.
function dateValue(value) {
    if (value == null || value === "") return null;

    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) return null;

        const pad = (number) => String(number).padStart(2, "0");

        return (
            value.getFullYear() + "-" +
            pad(value.getMonth() + 1) + "-" +
            pad(value.getDate()) + " " +
            pad(value.getHours()) + ":" +
            pad(value.getMinutes()) + ":" +
            pad(value.getSeconds())
        );
    }

    const raw = String(value).trim();

    if (!raw || raw === "-" || raw === "—") return null;

    // YYYY-MM-DD hoặc YYYY-MM-DD HH:mm:ss
    const localMatch = raw.match(
        /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/
    );
    if (localMatch) {
        const [, year, month, day, hour = "0", minute = "0", second = "0"] =
            localMatch;

        const y = Number(year);
        const m = Number(month);
        const d = Number(day);
        const h = Number(hour);
        const min = Number(minute);
        const s = Number(second);

        const check = new Date(Date.UTC(y, m - 1, d));

        if (
            check.getUTCFullYear() !== y ||
            check.getUTCMonth() !== m - 1 ||
            check.getUTCDate() !== d ||
            h > 23 || min > 59 || s > 59
        ) {
            return null;
        }

        return (
            `${year}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")} ` +
            `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(s).padStart(2, "0")}`
        );
    }

    // ISO có timezone: chuyển về thời gian tương ứng trên server.
    const date = new Date(raw);

    if (Number.isNaN(date.getTime())) return null;

    const pad = (number) => String(number).padStart(2, "0");

    return (
        date.getFullYear() + "-" +
        pad(date.getMonth() + 1) + "-" +
        pad(date.getDate()) + " " +
        pad(date.getHours()) + ":" +
        pad(date.getMinutes()) + ":" +
        pad(date.getSeconds())
    );
}
function getConversionTimePrecision(value) {
    // Excel parser có thể chuyển cả ô chỉ có ngày thành Date.
    // Không thể suy ra độ chính xác từ Date object.
    if (value instanceof Date) {
        return "unknown";
    }

    const raw = String(value ?? "").trim();

    if (!raw) return "unknown";

    // Có giờ, phút hoặc giây.
    if (
        /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i.test(raw)
    ) {
        return "datetime";
    }

    // Chỉ có ngày.
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        return "date";
    }

    return "unknown";
}
function normalizeOrder(row) {
    const data = normalizeRow(row);

    const checkoutId = text(pick(data, "Check Out ID"), 150);
    const skuOrderId = text(pick(data, "Sku Order ID"), 150);
    const subOrderId = text(pick(data, "Sub Order ID"), 150);

    const productId = text(pick(data, "Product ID"), 100);
    const skuId = text(pick(data, "SKU"), 100);

    const conversionTimeRaw = pick(data, "Conversion Time");

    const conversionTime = dateValue(conversionTimeRaw);

    const parserPrecisionRaw = String(
        row.__conversionTimePrecision || ""
    ).trim().toLowerCase();

    const parserPrecision = parserPrecisionRaw === "date_only"
        ? "date"
        : parserPrecisionRaw;

    const conversionTimePrecision = [
        "date",
        "datetime",
        "unknown"
    ].includes(parserPrecision)
        ? parserPrecision
        : getConversionTimePrecision(conversionTimeRaw);

    if (!subOrderId && !skuOrderId && !checkoutId) {
        throw new Error("AFFILIATE_ORDER_IDENTIFIER_REQUIRED");
    }

    const fallbackKey = "fallback:" + crypto.createHash("sha256")
        .update([
            checkoutId || "",
            skuOrderId || "",
            productId || "",
            skuId || "",
            conversionTime || ""
        ].join("|"))
        .digest("hex");

    return {
        externalCheckoutId: checkoutId,
        skuOrderId,
        externalSubOrderId: subOrderId || fallbackKey,
        fallbackKey,
        conversionTimePrecision,

        productExternalId: productId,
        skuExternalId: skuId,

        productName: text(pick(data, "Product Name"), 500),
        orderStatus: text(pick(data, "Status"), 80),
        platform: text(pick(data, "Platform"), 80),
        country: text(pick(data, "Country"), 10),

        conversionTime,
        fulfilledTime: dateValue(pick(data, "Fulfilled Time")),
        deliveredTime: dateValue(pick(data, "Delivered Time")),
        returnedTime: dateValue(pick(data, "Returned Time")),

        orderAmount: decimal(pick(data, "Order Amount")),
        adjustment: adjustmentDecimal(pick(data, "Adjustment")),
        currency: text(pick(data, "Currency"), 10) || "VND",
        commissionRate: decimal(pick(data, "Commission Rate")),
        payout: decimal(pick(data, "Payout")),

        validity: text(pick(data, "Validity"), 100),
        paymentStatus: text(pick(data, "Payment Status"), 80),
        paymentAdviceId: text(pick(data, "Payment Advice ID"), 150),
        paymentBillPeriod: text(pick(data, "Payment Bill Period"), 80),

        attribution: text(pick(data, "Attribution"), 150),
        affSubId: text(pick(data, "Aff Sub ID"), 150),

        subId1: text(pick(data, "Sub ID 1"), 150),
        subId2: text(pick(data, "Sub ID 2"), 150),
        subId3: text(pick(data, "Sub ID 3"), 150),
        subId4: text(pick(data, "Sub ID 4"), 150),
        subId5: text(pick(data, "Sub ID 5"), 150),
        subId6: text(pick(data, "Sub ID 6"), 150),

        rawData: {
    ...row,
    __conversionTimePrecision: conversionTimePrecision
}
    };
}

async function resolveNetwork(conn, networkCode = "lazada") {
    const [rows] = await conn.execute(
        `SELECT id
         FROM affiliate_networks
         WHERE code = ?
           AND status = 'active'
         LIMIT 1`,
        [networkCode]
    );

    if (!rows.length) {
        throw new Error("AFFILIATE_NETWORK_NOT_FOUND");
    }

    return rows[0].id;
}

async function findExistingOrder(conn, networkId, order) {
    // 1. Ưu tiên Sub Order ID chính thức.
    if (
        order.externalSubOrderId &&
        !order.externalSubOrderId.startsWith("fallback:")
    ) {
        const [rows] = await conn.execute(
            `SELECT id
             FROM affiliate_orders
             WHERE network_id = ?
               AND external_sub_order_id = ?
             LIMIT 1
             FOR UPDATE`,
            [networkId, order.externalSubOrderId]
        );

        if (rows.length) return rows[0].id;
    }

    // 2. Tìm bằng fallback key hiện tại.
    const [fallbackRows] = await conn.execute(
        `SELECT id
         FROM affiliate_orders
         WHERE network_id = ?
           AND external_sub_order_id = ?
         LIMIT 1
         FOR UPDATE`,
        [networkId, order.fallbackKey]
    );

    if (fallbackRows.length) return fallbackRows[0].id;

    // 3. Tìm bằng Sku Order ID.
    if (order.skuOrderId) {
        const [skuRows] = await conn.execute(
            `SELECT id
             FROM affiliate_orders
             WHERE network_id = ?
               AND sku_order_id = ?
             LIMIT 2
             FOR UPDATE`,
            [networkId, order.skuOrderId]
        );

        if (skuRows.length > 1) {
            throw new Error("AFFILIATE_ORDER_MATCH_AMBIGUOUS");
        }

        if (skuRows.length === 1) return skuRows[0].id;
    }

    // 4. Tương thích fallback key của phiên bản cũ.
    // Phiên bản cũ không đưa skuOrderId vào fallback hash.
    // Chỉ dò khi có đủ 4 trường để tránh ghép nhầm đơn.
    if (
        order.externalCheckoutId &&
        order.productExternalId &&
        order.skuExternalId &&
        order.conversionTime
    ) {
        const [legacyRows] = await conn.execute(
            `SELECT id
             FROM affiliate_orders
             WHERE network_id = ?
               AND external_checkout_id = ?
               AND product_external_id = ?
               AND sku_external_id = ?
               AND conversion_time = ?
               AND external_sub_order_id LIKE 'fallback:%'
             LIMIT 2
             FOR UPDATE`,
            [
                networkId,
                order.externalCheckoutId,
                order.productExternalId,
                order.skuExternalId,
                order.conversionTime
            ]
        );

        if (legacyRows.length > 1) {
            throw new Error("AFFILIATE_ORDER_MATCH_AMBIGUOUS");
        }

        if (legacyRows.length === 1) return legacyRows[0].id;
    }

    return null;
}
function buildOrderValues(order) {
    return [
        order.externalCheckoutId,
        order.skuOrderId,
        order.externalSubOrderId,
        order.productExternalId,
        order.skuExternalId,
        order.productName,
        order.orderStatus,
        order.platform,
        order.country,
        order.conversionTime,
        order.fulfilledTime,
        order.deliveredTime,
        order.returnedTime,
        order.orderAmount,
        order.adjustment,
        order.currency,
        order.commissionRate,
        order.payout,
        order.validity,
        order.paymentStatus,
        order.paymentAdviceId,
        order.paymentBillPeriod,
        order.attribution,
        order.affSubId,
        order.subId1,
        order.subId2,
        order.subId3,
        order.subId4,
        order.subId5,
        order.subId6,
        JSON.stringify(order.rawData)
    ];
}


async function updateExistingOrder(conn, order, existingId) {
    const values = buildOrderValues(order);

    await conn.execute(
        `UPDATE affiliate_orders SET
            external_checkout_id = COALESCE(?, external_checkout_id),
            sku_order_id = COALESCE(?, sku_order_id),

            external_sub_order_id = CASE
                WHEN ? LIKE 'fallback:%'
                     AND external_sub_order_id NOT LIKE 'fallback:%'
                THEN external_sub_order_id
                ELSE ?
            END,

            product_external_id = COALESCE(?, product_external_id),
            sku_external_id = COALESCE(?, sku_external_id),
            product_name = COALESCE(?, product_name),
            order_status = COALESCE(?, order_status),
            platform = COALESCE(?, platform),
            country = COALESCE(?, country),

            conversion_time = COALESCE(?, conversion_time),
            fulfilled_time = COALESCE(?, fulfilled_time),
            delivered_time = COALESCE(?, delivered_time),
            returned_time = COALESCE(?, returned_time),

            order_amount = COALESCE(?, order_amount),
            adjustment = COALESCE(?, adjustment),
            currency = COALESCE(?, currency),
            commission_rate = COALESCE(?, commission_rate),
            payout = COALESCE(?, payout),

            validity = COALESCE(?, validity),

            payment_status = CASE
                WHEN LOWER(TRIM(COALESCE(payment_status, ''))) = 'paid'
                     AND LOWER(TRIM(COALESCE(?, ''))) <> 'paid'
                THEN payment_status
                ELSE COALESCE(?, payment_status)
            END,

            payment_advice_id = COALESCE(?, payment_advice_id),
            payment_bill_period = COALESCE(?, payment_bill_period),

            attribution = CASE
                WHEN attribution_status = 'verified'
                THEN attribution
                ELSE COALESCE(?, attribution)
            END,

            aff_sub_id = CASE
                WHEN attribution_status = 'verified'
                THEN aff_sub_id
                ELSE COALESCE(?, aff_sub_id)
            END,

            sub_id_1 = CASE
                WHEN attribution_status = 'verified'
                THEN sub_id_1
                ELSE COALESCE(?, sub_id_1)
            END,

            sub_id_2 = CASE
                WHEN attribution_status = 'verified'
                THEN sub_id_2
                ELSE COALESCE(?, sub_id_2)
            END,

            sub_id_3 = CASE
                WHEN attribution_status = 'verified'
                THEN sub_id_3
                ELSE COALESCE(?, sub_id_3)
            END,

            sub_id_4 = CASE
                WHEN attribution_status = 'verified'
                THEN sub_id_4
                ELSE COALESCE(?, sub_id_4)
            END,

            sub_id_5 = CASE
                WHEN attribution_status = 'verified'
                THEN sub_id_5
                ELSE COALESCE(?, sub_id_5)
            END,

            sub_id_6 = CASE
                WHEN attribution_status = 'verified'
                THEN sub_id_6
                ELSE COALESCE(?, sub_id_6)
            END,

            raw_data = ?,
            imported_at = NOW(),
            updated_at = NOW()

         WHERE id = ?`,
        [
            values[0],
            values[1],
            values[2],
            values[2],

            ...values.slice(3, 19),

            values[19],
            values[19],

            values[20],
            values[21],

            ...values.slice(22, 30),

            values[30],
            existingId
        ]
    );
}


async function insertNewOrder(conn, networkId, order) {
    const values = buildOrderValues(order);

    const [result] = await conn.execute(
        `INSERT INTO affiliate_orders (
            network_id,
            external_checkout_id,
            sku_order_id,
            external_sub_order_id,
            product_external_id,
            sku_external_id,
            product_name,
            order_status,
            platform,
            country,
            conversion_time,
            fulfilled_time,
            delivered_time,
            returned_time,
            order_amount,
            adjustment,
            currency,
            commission_rate,
            payout,
            validity,
            payment_status,
            payment_advice_id,
            payment_bill_period,
            attribution,
            aff_sub_id,
            sub_id_1,
            sub_id_2,
            sub_id_3,
            sub_id_4,
            sub_id_5,
            sub_id_6,
            raw_data,
            attribution_status,
            imported_at
        ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, 'pending', NOW()
        )`,
        [networkId, ...values]
    );

    return result.insertId;
}

async function importConversions(rows, options = {}) {
    if (!Array.isArray(rows) || !rows.length) {
        throw new Error("AFFILIATE_IMPORT_DATA_REQUIRED");
    }

    const networkCode = options.networkCode || "lazada";
    const conn = await db.getConnection();

    const result = {
        total: rows.length,
        imported: 0,
        updated: 0,
        failed: 0,
        errors: []
    };

    const orderIds = [];

    try {
        await conn.beginTransaction();

        const networkId = await resolveNetwork(conn, networkCode);

        for (let index = 0; index < rows.length; index++) {
            try {
                const order = normalizeOrder(rows[index]);

                const existingId = await findExistingOrder(
                    conn,
                    networkId,
                    order
                );

                if (existingId) {
                    await updateExistingOrder(
                        conn,
                        order,
                        existingId
                    );

                    orderIds.push(Number(existingId));
                    result.updated++;
                } else {
                    const newId = await insertNewOrder(
                        conn,
                        networkId,
                        order
                    );

                    orderIds.push(Number(newId));
                    result.imported++;
                }
            } catch (error) {
                result.failed++;

                result.errors.push({
                    row: rows[index]?.__rowNumber || index + 1,
                    code: error.message || "AFFILIATE_IMPORT_ROW_FAILED"
                });
            }
        }

        await conn.commit();

        return {
            ...result,
            orderIds: [...new Set(orderIds)]
        };
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}

module.exports = {
    normalizeOrder,
    importConversions
};
