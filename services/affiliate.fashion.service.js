"use strict";

const crypto = require("crypto");
const db = require("../db");

const analyzer = require("./affiliate.fashion.analyzer.service");

const MAX_ATTEMPTS = 5;
const RETRY_DELAY_MINUTES = 2;
const LOCK_MINUTES = 10;

function parseJson(value, fallback = {}) {
    if (value === null || value === undefined || value === "") {
        return fallback;
    }

    if (typeof value === "object") {
        return value;
    }

    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function json(value) {
    return JSON.stringify(value ?? null);
}

function makeDedupeKey(productId, type = "analyze") {
    return crypto
        .createHash("sha256")
        .update(`${productId}:${type}`)
        .digest("hex");
}

function hasValue(value) {
    return value !== null &&
        value !== undefined &&
        value !== "" &&
        (!Array.isArray(value) || value.length > 0);
}

// =========================================================
// ENQUEUE
// Gọi sau khi transaction tạo/cập nhật sản phẩm đã COMMIT.
// =========================================================

async function enqueueAnalysisJob(productId, options = {}) {
    const id = Number(productId);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error("INVALID_AFFILIATE_PRODUCT_ID");
    }

    const jobType = options.reanalyze === true
        ? "reanalyze"
        : "analyze";

    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        const [existingJobs] = await connection.query(
            `SELECT id
             FROM affiliate_fashion_analysis_jobs
             WHERE affiliate_product_id = ?
               AND status IN ('queued', 'processing')
             LIMIT 1
             FOR UPDATE`,
            [id]
        );

        if (existingJobs.length) {
            await connection.commit();

            return {
                productId: id,
                jobId: existingJobs[0].id,
                status: "already_queued"
            };
        }

        const dedupeKey = makeDedupeKey(
            id,
            `${jobType}:${crypto.randomUUID()}`
        );

        const [insertResult] = await connection.query(
            `INSERT INTO affiliate_fashion_analysis_jobs (
                affiliate_product_id,
                job_type,
                status,
                attempts,
                max_attempts,
                dedupe_key,
                payload,
                available_at
             ) VALUES (?, ?, 'queued', 0, ?, ?, ?, NOW())`,
            [
                id,
                jobType,
                MAX_ATTEMPTS,
                dedupeKey,
                json(options.payload || {})
            ]
        );

        await connection.query(
            `INSERT INTO affiliate_product_fashion (
                affiliate_product_id,
                analysis_status
             ) VALUES (?, 'pending')
             ON DUPLICATE KEY UPDATE
                analysis_status = IF(
                    analysis_status = 'processing',
                    analysis_status,
                    'pending'
                )`,
            [id]
        );

        await connection.commit();

        return {
            productId: id,
            jobId: insertResult.insertId,
            status: "queued"
        };

    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}
// =========================================================
// CLAIM JOB
// =========================================================

async function claimNextJob(workerName = "fashion-worker") {
    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        const [rows] = await connection.query(
            `SELECT *
             FROM affiliate_fashion_analysis_jobs
             WHERE (
                status = 'queued'
                AND available_at <= NOW()
             ) OR (
                status = 'processing'
                AND locked_until < NOW()
             )
             ORDER BY available_at ASC, id ASC
             LIMIT 1
             FOR UPDATE SKIP LOCKED`
        );

        if (!rows.length) {
            await connection.commit();
            return null;
        }

        const job = rows[0];

        await connection.query(
            `UPDATE affiliate_fashion_analysis_jobs
             SET
                status = 'processing',
                attempts = attempts + 1,
                started_at = NOW(),
                locked_by = ?,
                locked_until = DATE_ADD(NOW(), INTERVAL ? MINUTE),
                last_error = NULL
             WHERE id = ?`,
            [workerName, LOCK_MINUTES, job.id]
        );

        await connection.query(
            `UPDATE affiliate_product_fashion
             SET analysis_status = 'processing'
             WHERE affiliate_product_id = ?`,
            [job.affiliate_product_id]
        );

        await connection.commit();

        return {
            ...job,
            attempts: Number(job.attempts || 0) + 1,
            locked_by: workerName
        };

    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

// =========================================================
// MERGE ANALYSIS
// Không ghi đè field được admin xác nhận.
// =========================================================


function mergeAnalysis(existingRow, analysis) {
    const existing = existingRow || {};

    const confirmedFields = parseJson(
        existing.confirmed_fields,
        []
    );

    const confirmed = new Set(
        Array.isArray(confirmedFields)
            ? confirmedFields
            : []
    );

    const oldSources = parseJson(
        existing.field_sources,
        {}
    );

    const oldConfidence = parseJson(
        existing.field_confidence,
        {}
    );

    const nextSources = { ...oldSources };
    const nextConfidence = { ...oldConfidence };

    const merged = {};

    for (const field of analyzer.FIELD_NAMES) {
        const oldValue = existing[field];
        const newValue = analysis.result[field];

        // Dữ liệu admin xác nhận luôn được ưu tiên cao nhất.
        if (confirmed.has(field)) {
            merged[field] = oldValue;
            continue;
        }

        // garment_type được ánh xạ từ danh mục:
        // giữ nguyên, không để Analyzer ghi đè.
        if (
            field === "garment_type" &&
            oldSources[field] === "category" &&
            hasValue(oldValue)
        ) {
            merged[field] = oldValue;
            continue;
        }

        if (hasValue(newValue)) {
            merged[field] = newValue;
            nextSources[field] =
                analysis.field_sources[field] || "rule";

            nextConfidence[field] =
                analysis.field_confidence[field] || 0;
        } else {
            merged[field] = oldValue ?? null;
        }
    }

    const known = analyzer.FIELD_NAMES.filter(
        field => hasValue(merged[field])
    );

    const scoreValues = known.map(
        field => Number(nextConfidence[field] || 0)
    );

    const confidenceScore = scoreValues.length
        ? Math.round(
            scoreValues.reduce((sum, value) => sum + value, 0) /
            scoreValues.length * 100
        )
        : 0;

    return {
        ...merged,
        field_sources: nextSources,
        field_confidence: nextConfidence,
        confirmed_fields: [...confirmed],
        confidence_score: confidenceScore
    };
}

// =========================================================
// PROCESS JOB
// =========================================================

async function processJob(job) {
    const startedAt = Date.now();
    const connection = await db.getConnection();

    try {
        await connection.beginTransaction();

        const [products] = await connection.query(
            `SELECT
                id,
                title,
                short_description,
                category_id,
                image_url,
                final_url
             FROM affiliate_products
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [job.affiliate_product_id]
        );

        if (!products.length) {
            throw new Error("AFFILIATE_PRODUCT_NOT_FOUND");
        }

        const product = products[0];

        const [metadataRows] = await connection.query(
            `SELECT *
             FROM affiliate_product_fashion
             WHERE affiliate_product_id = ?
             LIMIT 1
             FOR UPDATE`,
            [product.id]
        );

        const existing = metadataRows[0] || {};

        const analysis = analyzer.analyzeProduct(product);
        const merged = mergeAnalysis(existing, analysis);

        const knownFields = analyzer.FIELD_NAMES.filter(
            field => hasValue(merged[field])
        );

        const allFieldsConfirmed =
            analyzer.FIELD_NAMES.every(field =>
                merged.confirmed_fields.includes(field)
            );

        const reviewStatus = allFieldsConfirmed
            ? "confirmed"
            : knownFields.length
                ? "needs_review"
                : "not_reviewed";

        const analysisStatus = knownFields.length
            ? "partial"
            : "completed";

        const fields = [
            ...analyzer.FIELD_NAMES,
            "field_sources",
            "field_confidence",
            "confirmed_fields"
        ];

        const values = fields.map(field => {
            const value = merged[field];

            if (
                field === "field_sources" ||
                field === "field_confidence" ||
                field === "confirmed_fields" ||
                [
                    "colors",
                    "styles",
                    "body_shapes",
                    "skin_tones",
                    "sizes",
                    "attributes"
                ].includes(field)
            ) {
                return json(value);
            }

            return value ?? null;
        });

        if (metadataRows.length) {
            const assignments = fields
                .map(field => `\`${field}\` = ?`)
                .join(", ");

            await connection.query(
                `UPDATE affiliate_product_fashion
                 SET
                    ${assignments},
                    analysis_status = ?,
                    review_status = ?,
                    confidence_score = ?,
                    analyzer_version = ?,
                    analysis_error = NULL,
                    analyzed_at = NOW()
                 WHERE affiliate_product_id = ?`,
                [
                    ...values,
                    analysisStatus,
                    reviewStatus,
                    merged.confidence_score,
                    analysis.analyzer_version,
                    product.id
                ]
            );
        } else {
            const columns = [
                "affiliate_product_id",
                ...fields,
                "analysis_status",
                "review_status",
                "confidence_score",
                "analyzer_version",
                "analyzed_at"
            ];

            const placeholders = columns.map(() => "?").join(", ");

            await connection.query(
                `INSERT INTO affiliate_product_fashion (
                    ${columns.map(field => `\`${field}\``).join(", ")}
                 ) VALUES (${placeholders})`,
                [
                    product.id,
                    ...values,
                    analysisStatus,
                    reviewStatus,
                    merged.confidence_score,
                    analysis.analyzer_version,
                    new Date()
                ]
            );
        }

        await connection.query(
            `INSERT INTO affiliate_fashion_analysis_logs (
                job_id,
                affiliate_product_id,
                analyzer_version,
                status,
                input_snapshot,
                result_snapshot,
                confidence_score,
                duration_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                job.id,
                product.id,
                analysis.analyzer_version,
                analysisStatus,
                json({
                    title: product.title,
                    short_description: product.short_description,
                    category_id: product.category_id
                }),
                json(merged),
                merged.confidence_score,
                Date.now() - startedAt
            ]
        );

        await connection.query(
            `UPDATE affiliate_fashion_analysis_jobs
             SET
                status = 'completed',
                finished_at = NOW(),
                locked_by = NULL,
                locked_until = NULL,
                last_error = NULL
             WHERE id = ?`,
            [job.id]
        );

        await connection.commit();

        return {
            jobId: job.id,
            productId: product.id,
            status: "completed",
            confidenceScore: merged.confidence_score
        };

    } catch (error) {
        await connection.rollback();

        const message = String(
            error?.message || error
        ).slice(0, 5000);

        const attempts = Number(job.attempts || 1);
        const exhausted = attempts >= Number(
            job.max_attempts || MAX_ATTEMPTS
        );

        await db.query(
            `UPDATE affiliate_fashion_analysis_jobs
             SET
                status = ?,
                last_error = ?,
                available_at = IF(
                    ? = 1,
                    available_at,
                    DATE_ADD(NOW(), INTERVAL ? MINUTE)
                ),
                finished_at = IF(? = 1, NOW(), NULL),
                locked_by = NULL,
                locked_until = NULL
             WHERE id = ?`,
            [
                exhausted ? "failed" : "queued",
                message,
                exhausted ? 1 : 0,
                RETRY_DELAY_MINUTES,
                exhausted ? 1 : 0,
                job.id
            ]
        );

        await db.query(
            `UPDATE affiliate_product_fashion
             SET
                analysis_status = ?,
                analysis_error = ?
             WHERE affiliate_product_id = ?`,
            [
                exhausted ? "failed" : "pending",
                message,
                job.affiliate_product_id
            ]
        );

        await db.query(
            `INSERT INTO affiliate_fashion_analysis_logs (
                job_id,
                affiliate_product_id,
                analyzer_version,
                status,
                error_message,
                duration_ms
            ) VALUES (?, ?, ?, 'failed', ?, ?)`,
            [
                job.id,
                job.affiliate_product_id,
                analyzer.ANALYZER_VERSION,
                message,
                Date.now() - startedAt
            ]
        );

        return {
            jobId: job.id,
            productId: job.affiliate_product_id,
            status: exhausted ? "failed" : "retrying",
            error: message
        };

    } finally {
        connection.release();
    }
}

// =========================================================
// WORKER
// =========================================================

async function processNextJob(workerName) {
    const job = await claimNextJob(workerName);

    if (!job) {
        return {
            status: "idle"
        };
    }

    return processJob(job);
}

module.exports = {
    enqueueAnalysisJob,
    claimNextJob,
    processJob,
    processNextJob
};