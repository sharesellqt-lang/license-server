
"use strict";

const db = require("../db");
const fashionService = require("./affiliate.fashion.service");

const FIELD_TYPES = {
    garment_type: "string",
    target_gender: "string",
    fit_type: "string",
    material: "string",
    colors: "json",
    styles: "json",
    body_shapes: "json",
    skin_tones: "json",
    sizes: "json",
    height_min_cm: "number",
    height_max_cm: "number",
    weight_min_kg: "number",
    weight_max_kg: "number",
    attributes: "json"
};

const JSON_FIELDS = new Set([
    "colors",
    "styles",
    "body_shapes",
    "skin_tones",
    "sizes",
    "attributes",
    "field_sources",
    "field_confidence",
    "confirmed_fields"
]);

function unwrap(result) {
    if (Array.isArray(result) && result.length === 2) {
        return result[0];
    }

    return result;
}

async function queryRows(executor, sql, params = []) {
    const result = await executor.query(sql, params);
    return unwrap(result);
}

function parseJson(value, fallback) {
    if (value == null) return fallback;

    if (typeof value === "object") {
        return value;
    }

    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function positiveInt(value, fallback, max = 100) {
    const number = Number.parseInt(value, 10);

    if (!Number.isFinite(number) || number < 1) {
        return fallback;
    }

    return Math.min(number, max);
}

function validateFieldValue(field, value) {
    const type = FIELD_TYPES[field];

    if (!type) {
        throw new Error("FASHION_FIELD_NOT_ALLOWED");
    }

    if (value === null || value === undefined || value === "") {
        return null;
    }

    if (type === "number") {
        const number = Number(value);

        if (!Number.isFinite(number) || number < 0) {
            throw new Error("INVALID_FASHION_FIELD_VALUE");
        }

        return number;
    }

    if (type === "json") {
        if (!Array.isArray(value) && typeof value !== "object") {
            throw new Error("INVALID_FASHION_FIELD_VALUE");
        }

        return value;
    }

    if (typeof value !== "string") {
        throw new Error("INVALID_FASHION_FIELD_VALUE");
    }

    const normalized = value.trim();

    if (normalized.length > 500) {
        throw new Error("FASHION_FIELD_VALUE_TOO_LONG");
    }

    return normalized || null;
}

function serializeFieldValue(field, value) {
    if (JSON_FIELDS.has(field)) {
        return value === null ? null : JSON.stringify(value);
    }

    return value;
}

function normalizeMetadata(row) {
    if (!row) return null;

    return {
        ...row,
        colors: parseJson(row.colors, []),
        styles: parseJson(row.styles, []),
        body_shapes: parseJson(row.body_shapes, []),
        skin_tones: parseJson(row.skin_tones, []),
        sizes: parseJson(row.sizes, []),
        attributes: parseJson(row.attributes, {}),
        field_sources: parseJson(row.field_sources, {}),
        field_confidence: parseJson(row.field_confidence, {}),
        confirmed_fields: parseJson(row.confirmed_fields, [])
    };
}

async function listProducts(options = {}) {
    const page = positiveInt(options.page, 1, 1000000);
    const limit = positiveInt(options.limit, 20, 100);
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    if (options.reviewStatus) {
        conditions.push("f.review_status = ?");
        params.push(String(options.reviewStatus));
    }

    if (options.analysisStatus) {
        conditions.push("f.analysis_status = ?");
        params.push(String(options.analysisStatus));
    }

    if (options.keyword) {
        conditions.push("(p.title LIKE ? OR p.product_id LIKE ? OR p.sku_id LIKE ?)");
        const keyword = `%${String(options.keyword).trim()}%`;
        params.push(keyword, keyword, keyword);
    }

    const where = conditions.length
        ? `WHERE ${conditions.join(" AND ")}`
        : "";

    const countRows = await queryRows(
        db,
        `
            SELECT COUNT(*) AS total
            FROM affiliate_product_fashion f
            INNER JOIN affiliate_products p
                ON p.id = f.affiliate_product_id
            ${where}
        `,
        params
    );

    const rows = await queryRows(
        db,
        `
            SELECT
                f.*,
                p.network_id,
                p.product_id,
                p.sku_id,
                p.title,
                p.image_url,
                p.price,
                p.currency,
                p.status AS product_status
            FROM affiliate_product_fashion f
            INNER JOIN affiliate_products p
                ON p.id = f.affiliate_product_id
            ${where}
            ORDER BY
                CASE
                    WHEN f.review_status = 'needs_review' THEN 0
                    WHEN f.review_status = 'not_reviewed' THEN 1
                    ELSE 2
                END,
                f.updated_at DESC
            LIMIT ? OFFSET ?
        `,
        [...params, limit, offset]
    );

    return {
        items: rows.map(normalizeMetadata),
        pagination: {
            page,
            limit,
            total: Number(countRows[0]?.total || 0),
            totalPages: Math.ceil(
                Number(countRows[0]?.total || 0) / limit
            )
        }
    };
}

async function getProductDetail(productId) {
    const rows = await queryRows(
        db,
        `
            SELECT
                f.*,
                p.network_id,
                p.product_id,
                p.sku_id,
                p.title,
                p.short_description,
                p.image_url,
                p.price,
                p.currency,
                p.affiliate_link,
                p.status AS product_status
            FROM affiliate_product_fashion f
            INNER JOIN affiliate_products p
                ON p.id = f.affiliate_product_id
            WHERE f.affiliate_product_id = ?
            LIMIT 1
        `,
        [productId]
    );

    if (!rows.length) {
        throw new Error("FASHION_PRODUCT_NOT_FOUND");
    }

    const analysisLogs = await queryRows(
        db,
        `
            SELECT *
            FROM affiliate_fashion_analysis_logs
            WHERE affiliate_product_id = ?
            ORDER BY created_at DESC
            LIMIT 30
        `,
        [productId]
    );

    const reviewLogs = await queryRows(
        db,
        `
            SELECT *
            FROM affiliate_fashion_review_logs
            WHERE affiliate_product_id = ?
            ORDER BY created_at DESC
            LIMIT 30
        `,
        [productId]
    );

    return {
        product: normalizeMetadata(rows[0]),
        analysisLogs: analysisLogs.map((row) => ({
            ...row,
            input_snapshot: parseJson(row.input_snapshot, {}),
            result_snapshot: parseJson(row.result_snapshot, {})
        })),
        reviewLogs: reviewLogs.map((row) => ({
            ...row,
            changed_fields: parseJson(row.changed_fields, []),
            before_snapshot: parseJson(row.before_snapshot, {}),
            after_snapshot: parseJson(row.after_snapshot, {})
        }))
    };
}

async function updateFields(productId, adminUserId, fields, note = null) {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
        throw new Error("INVALID_FASHION_FIELDS");
    }

    const entries = Object.entries(fields);

    if (!entries.length) {
        throw new Error("FASHION_FIELDS_REQUIRED");
    }

    if (entries.length > Object.keys(FIELD_TYPES).length) {
        throw new Error("TOO_MANY_FASHION_FIELDS");
    }

    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        const rows = await queryRows(
            connection,
            `
                SELECT *
                FROM affiliate_product_fashion
                WHERE affiliate_product_id = ?
                FOR UPDATE
            `,
            [productId]
        );

        if (!rows.length) {
            throw new Error("FASHION_PRODUCT_NOT_FOUND");
        }

        const before = normalizeMetadata(rows[0]);
        const fieldSources = { ...before.field_sources };
        const fieldConfidence = { ...before.field_confidence };
        const confirmedFields = new Set(before.confirmed_fields);

        const assignments = [];
        const params = [];
        const changedFields = [];

        for (const [field, rawValue] of entries) {
            if (!Object.prototype.hasOwnProperty.call(FIELD_TYPES, field)) {
                throw new Error("FASHION_FIELD_NOT_ALLOWED");
            }

            const value = validateFieldValue(field, rawValue);

            assignments.push(`\`${field}\` = ?`);
            params.push(serializeFieldValue(field, value));

            fieldSources[field] = "admin";
            fieldConfidence[field] = 1;
            confirmedFields.add(field);
            changedFields.push(field);
        }

        assignments.push("field_sources = ?");
        params.push(JSON.stringify(fieldSources));

        assignments.push("field_confidence = ?");
        params.push(JSON.stringify(fieldConfidence));

        assignments.push("confirmed_fields = ?");
        params.push(JSON.stringify([...confirmedFields]));

        assignments.push("review_status = ?");
        params.push("confirmed");

        assignments.push("confirmed_by = ?");
        params.push(adminUserId || null);

        assignments.push("confirmed_at = NOW()");

        assignments.push("updated_at = NOW()");

        params.push(productId);

        await queryRows(
            connection,
            `
                UPDATE affiliate_product_fashion
                SET ${assignments.join(", ")}
                WHERE affiliate_product_id = ?
            `,
            params
        );

        const afterRows = await queryRows(
            connection,
            `
                SELECT *
                FROM affiliate_product_fashion
                WHERE affiliate_product_id = ?
                LIMIT 1
            `,
            [productId]
        );

        const after = normalizeMetadata(afterRows[0]);

        await queryRows(
            connection,
            `
                INSERT INTO affiliate_fashion_review_logs (
                    affiliate_product_id,
                    admin_user_id,
                    action,
                    changed_fields,
                    before_snapshot,
                    after_snapshot,
                    note
                )
                VALUES (?, ?, 'update_fields', ?, ?, ?, ?)
            `,
            [
                productId,
                adminUserId || null,
                JSON.stringify(changedFields),
                JSON.stringify(before),
                JSON.stringify(after),
                note || null
            ]
        );

        await connection.commit();

        return after;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

async function confirmFields(productId, adminUserId, fields = null, note = null) {
    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        const rows = await queryRows(
            connection,
            `
                SELECT *
                FROM affiliate_product_fashion
                WHERE affiliate_product_id = ?
                FOR UPDATE
            `,
            [productId]
        );

        if (!rows.length) {
            throw new Error("FASHION_PRODUCT_NOT_FOUND");
        }

        const before = normalizeMetadata(rows[0]);
        const confirmedFields = new Set(before.confirmed_fields);

        const selectedFields = fields == null
            ? Object.keys(FIELD_TYPES).filter((field) => {
                return before[field] !== null &&
                    before[field] !== undefined;
            })
            : fields;

        if (!Array.isArray(selectedFields) || !selectedFields.length) {
            throw new Error("FASHION_CONFIRM_FIELDS_REQUIRED");
        }

        for (const field of selectedFields) {
            if (!Object.prototype.hasOwnProperty.call(FIELD_TYPES, field)) {
                throw new Error("FASHION_FIELD_NOT_ALLOWED");
            }

            confirmedFields.add(field);
        }

        const fieldSources = { ...before.field_sources };
        const fieldConfidence = { ...before.field_confidence };

        for (const field of selectedFields) {
            if (!fieldSources[field]) {
                fieldSources[field] = "admin";
            }

            if (fieldConfidence[field] == null) {
                fieldConfidence[field] = 1;
            }
        }

        await queryRows(
            connection,
            `
                UPDATE affiliate_product_fashion
                SET
                    confirmed_fields = ?,
                    field_sources = ?,
                    field_confidence = ?,
                    review_status = 'confirmed',
                    confirmed_by = ?,
                    confirmed_at = NOW(),
                    updated_at = NOW()
                WHERE affiliate_product_id = ?
            `,
            [
                JSON.stringify([...confirmedFields]),
                JSON.stringify(fieldSources),
                JSON.stringify(fieldConfidence),
                adminUserId || null,
                productId
            ]
        );

        const afterRows = await queryRows(
            connection,
            `
                SELECT *
                FROM affiliate_product_fashion
                WHERE affiliate_product_id = ?
                LIMIT 1
            `,
            [productId]
        );

        const after = normalizeMetadata(afterRows[0]);

        await queryRows(
            connection,
            `
                INSERT INTO affiliate_fashion_review_logs (
                    affiliate_product_id,
                    admin_user_id,
                    action,
                    changed_fields,
                    before_snapshot,
                    after_snapshot,
                    note
                )
                VALUES (?, ?, 'confirm_fields', ?, ?, ?, ?)
            `,
            [
                productId,
                adminUserId || null,
                JSON.stringify(selectedFields),
                JSON.stringify(before),
                JSON.stringify(after),
                note || null
            ]
        );

        await connection.commit();

        return after;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

async function reanalyzeProduct(productId, adminUserId, note = null) {
    const rows = await queryRows(
        db,
        `
            SELECT id
            FROM affiliate_products
            WHERE id = ?
            LIMIT 1
        `,
        [productId]
    );

    if (!rows.length) {
        throw new Error("AFFILIATE_PRODUCT_NOT_FOUND");
    }

 const result = await fashionService.enqueueAnalysisJob(productId, {
    reanalyze: true,
    payload: {
        requestedBy: adminUserId || null,
        note: note || null
    }
});

    await queryRows(
        db,
        `
            INSERT INTO affiliate_fashion_review_logs (
                affiliate_product_id,
                admin_user_id,
                action,
                changed_fields,
                before_snapshot,
                after_snapshot,
                note
            )
            VALUES (?, ?, 'request_reanalysis', '[]', '{}', ?, ?)
        `,
        [
            productId,
            adminUserId || null,
            JSON.stringify({ job: result || null }),
            note || null
        ]
    );

    return {
        success: true,
        job: result || null
    };
}

async function reanalyzeAllProducts(adminUserId) {
    const rows = await queryRows(
        db,
        `
        SELECT id
        FROM affiliate_products
        ORDER BY id ASC
        `,
        []
    );

    const stats = {
        total: rows.length,
        queued: 0,
        alreadyQueued: 0,
        failed: 0
    };

    for (const row of rows) {
        try {
            const result = await fashionService.enqueueAnalysisJob(
                row.id,
                {
                    reanalyze: true
                }
            );

            if (result.status === "already_queued") {
                stats.alreadyQueued++;
            } else {
                stats.queued++;
            }
        } catch (error) {
            stats.failed++;

            console.error(
                "[FASHION REANALYZE ALL]",
                row.id,
                error.message
            );
        }
    }

    return {
        success: true,
        stats
    };
}


module.exports = {
    // Giữ nguyên các hàm đang có
    listProducts,
    getProductDetail,
    updateFields,
    confirmFields,
    reanalyzeProduct,

    // Thêm hàm này
    reanalyzeAllProducts
};
