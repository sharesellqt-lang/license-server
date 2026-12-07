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

const GARMENT_STYLE_RULES = {
    outfit_set: ["casual", "elegant", "minimalist"],
    ao_dai: ["elegant", "vintage"],
    t_shirt: ["casual", "sporty", "streetwear"],
    shirt: ["casual", "elegant", "minimalist"],
    hoodie: ["streetwear", "sporty", "casual"],
    jacket: ["casual", "streetwear", "sporty"],
    sweater: ["casual", "minimalist", "elegant"],
    trousers: ["casual", "elegant", "minimalist"],
    jeans: ["casual", "streetwear", "vintage"],
    shorts: ["casual", "sporty", "streetwear"],
    dress: ["elegant", "casual", "vintage"],
    skirt: ["elegant", "casual", "vintage"],
    sleepwear: ["casual", "minimalist"],
    underwear: ["minimalist", "sporty"],
    religious_clothing: ["minimalist", "casual"],
    wedding_dress: ["elegant", "vintage"],
    kids_clothing: ["casual", "sporty"]
};

function inferStylesFromGarmentType(garmentType) {
    const type = String(garmentType || "")
        .trim()
        .toLowerCase();

    return GARMENT_STYLE_RULES[type]
        ? [...GARMENT_STYLE_RULES[type]]
        : [];
}


async function backfillFashionStyles(options = {}) {
    const batchSize = Math.min(
        Math.max(Number(options.batchSize) || 100, 1),
        200
    );

    const stats = {
        scanned: 0,
        updated: 0,
        skippedConfirmed: 0,
        skippedImported: 0,
        skippedExisting: 0,
        skippedNoGarmentType: 0,
        skippedUnmapped: 0,
        skippedUnchanged: 0,
        batches: 0
    };

    let lastId = 0;

    while (true) {
        const connection = await db.getConnection();

        try {
            await connection.beginTransaction();

            const [rows] = await connection.query(
                `
                SELECT
                    p.id AS product_id,
                    f.garment_type,
                    f.styles,
                    f.field_sources,
                    f.field_confidence,
                    f.confirmed_fields
                FROM affiliate_products p
                INNER JOIN affiliate_product_fashion f
                    ON f.affiliate_product_id = p.id
                WHERE p.id > ?
                ORDER BY p.id ASC
                LIMIT ?
                FOR UPDATE
                `,
                [lastId, batchSize]
            );

            if (!rows.length) {
                await connection.commit();
                break;
            }

            for (const row of rows) {
                stats.scanned++;

                const productId = Number(row.product_id);
                lastId = productId;

                const garmentType = String(
                    row.garment_type || ""
                ).trim();

                if (!garmentType) {
                    stats.skippedNoGarmentType++;
                    continue;
                }

                const confirmedFields = parseJson(
                    row.confirmed_fields,
                    []
                );

                const confirmed = new Set(
                    Array.isArray(confirmedFields)
                        ? confirmedFields
                        : []
                );

                // Bảo vệ dữ liệu Admin, kể cả styles = [].
                if (confirmed.has("styles")) {
                    stats.skippedConfirmed++;
                    continue;
                }

                const sources = parseJson(
                    row.field_sources,
                    {}
                );

                const confidence = parseJson(
                    row.field_confidence,
                    {}
                );

                const oldStyles = parseJson(
                    row.styles,
                    []
                );

                const styles = Array.isArray(oldStyles)
                    ? oldStyles
                    : [];

                // Không ghi đè dữ liệu import hoặc Admin.
                if (
                    sources.styles === "import" ||
                    sources.styles === "admin"
                ) {
                    stats.skippedImported++;
                    continue;
                }

                const isAutoGenerated =
                    sources.styles === "rule";

                // Có styles từ nguồn khác thì giữ nguyên.
                if (styles.length > 0 && !isAutoGenerated) {
                    stats.skippedExisting++;
                    continue;
                }

                const inferredStyles =
                    inferStylesFromGarmentType(garmentType);

                if (!inferredStyles.length) {
                    stats.skippedUnmapped++;
                    continue;
                }

                if (
                    isAutoGenerated &&
                    JSON.stringify(styles) ===
                    JSON.stringify(inferredStyles)
                ) {
                    stats.skippedUnchanged++;
                    continue;
                }

                const nextSources = {
                    ...sources,
                    styles: "rule"
                };

                const nextConfidence = {
                    ...confidence,
                    styles: 0.75
                };

                await connection.query(
                    `
                    UPDATE affiliate_product_fashion
                    SET
                        styles = ?,
                        field_sources = ?,
                        field_confidence = ?
                    WHERE affiliate_product_id = ?
                    `,
                    [
                        JSON.stringify(inferredStyles),
                        JSON.stringify(nextSources),
                        JSON.stringify(nextConfidence),
                        productId
                    ]
                );

                stats.updated++;
            }

            await connection.commit();
            stats.batches++;

        } catch (error) {
            await connection.rollback();
            throw error;

        } finally {
            connection.release();
        }
    }

    console.log(
        "[FASHION STYLE BACKFILL COMPLETED]",
        stats
    );

    return stats;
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

        // 1. Đánh dấu failed các job đã hết số lần thử
        // nhưng vẫn còn queued hoặc processing do worker bị mất.
        await connection.query(
            `UPDATE affiliate_product_fashion f
             INNER JOIN affiliate_fashion_analysis_jobs j
                ON j.affiliate_product_id = f.affiliate_product_id
             SET f.analysis_status = 'failed'
             WHERE j.attempts >= ?
               AND (
                    (
                        j.status = 'queued'
                        AND j.available_at <= NOW()
                    )
                    OR
                    (
                        j.status = 'processing'
                        AND (
                            j.locked_until IS NULL
                            OR j.locked_until <= NOW()
                        )
                    )
               )
               AND f.analysis_status NOT IN ('partial', 'completed')`,
            [MAX_ATTEMPTS]
        );

        await connection.query(
            `UPDATE affiliate_fashion_analysis_jobs
             SET
                status = 'failed',
                last_error = COALESCE(
                    last_error,
                    'Maximum analysis attempts exceeded'
                ),
                locked_by = NULL,
                locked_until = NULL
             WHERE attempts >= ?
               AND (
                    (
                        status = 'queued'
                        AND available_at <= NOW()
                    )
                    OR
                    (
                        status = 'processing'
                        AND (
                            locked_until IS NULL
                            OR locked_until <= NOW()
                        )
                    )
               )`,
            [MAX_ATTEMPTS]
        );

        // 2. Lấy job hợp lệ.
        // SKIP LOCKED ngăn nhiều worker lấy cùng một job.
        const [rows] = await connection.query(
            `SELECT *
             FROM affiliate_fashion_analysis_jobs
             WHERE attempts < ?
               AND (
                    (
                        status = 'queued'
                        AND available_at <= NOW()
                    )
                    OR
                    (
                        status = 'processing'
                        AND (
                            locked_until IS NULL
                            OR locked_until <= NOW()
                        )
                    )
               )
             ORDER BY available_at ASC, id ASC
             LIMIT 1
             FOR UPDATE SKIP LOCKED`,
            [MAX_ATTEMPTS]
        );

        if (!rows.length) {
            await connection.commit();
            return null;
        }

        const job = rows[0];

        // 3. Claim job và gia hạn lease.
        await connection.query(
            `UPDATE affiliate_fashion_analysis_jobs
             SET
                status = 'processing',
                attempts = attempts + 1,
                started_at = NOW(),
                locked_by = ?,
                locked_until = DATE_ADD(
                    NOW(),
                    INTERVAL ? MINUTE
                ),
                last_error = NULL
             WHERE id = ?`,
            [workerName, LOCK_MINUTES, job.id]
        );

        // 4. Chỉ cập nhật trạng thái processing nếu chưa có
        // kết quả phân tích partial/completed cần được bảo toàn.
        await connection.query(
            `UPDATE affiliate_product_fashion
             SET analysis_status = 'processing'
             WHERE affiliate_product_id = ?
               AND (
                    analysis_status IS NULL
                    OR analysis_status NOT IN ('partial', 'completed')
               )`,
            [job.affiliate_product_id]
        );

        await connection.commit();

        return {
            ...job,
            status: "processing",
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

async function renewJobLock(jobId, workerName = "fashion-worker") {
    const [result] = await db.query(
        `UPDATE affiliate_fashion_analysis_jobs
         SET locked_until = DATE_ADD(NOW(), INTERVAL ? MINUTE)
         WHERE id = ?
           AND status = 'processing'
           AND locked_by = ?
           AND locked_until > NOW()`,
        [LOCK_MINUTES, jobId, workerName]
    );

    return result.affectedRows === 1;
}
// =========================================================
// MERGE ANALYSIS
// Không ghi đè field được admin xác nhận.
// =========================================================

function mergeAnalysis(existingRow, analysis) {
    const existing = existingRow || {};
    const analyzed = analysis?.result || {};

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

    const analysisSources = analysis?.field_sources || {};
    const analysisConfidence = analysis?.field_confidence || {};

    const nextSources = { ...oldSources };
    const nextConfidence = { ...oldConfidence };

    const merged = {};

    for (const field of analyzer.FIELD_NAMES) {
        const oldValue = existing[field];
        const newValue = analyzed[field];

        // 1. Admin xác nhận: giữ nguyên dữ liệu.
        if (confirmed.has(field)) {
            merged[field] = oldValue ?? (
                field === "styles" ||
                field === "colors" ||
                field === "body_shapes" ||
                field === "skin_tones" ||
                field === "sizes"
                    ? []
                    : null
            );

            continue;
        }

        // 2. garment_type từ category không bị AI ghi đè.
        if (
            field === "garment_type" &&
            oldSources[field] === "category" &&
            hasValue(oldValue)
        ) {
            merged[field] = oldValue;
            continue;
        }

        // 3. Dữ liệu import có giá trị được ưu tiên hơn AI.
        if (
            oldSources[field] === "import" &&
            hasValue(oldValue)
        ) {
            merged[field] = oldValue;
            continue;
        }

        // 4. AI bổ sung hoặc cập nhật trường chưa được bảo vệ.
        if (hasValue(newValue)) {
            merged[field] = newValue;

            nextSources[field] =
                analysisSources[field] || "rule";

            nextConfidence[field] =
                Number(analysisConfidence[field] || 0);
        } else {
            merged[field] = oldValue ?? (
                field === "styles" ||
                field === "colors" ||
                field === "body_shapes" ||
                field === "skin_tones" ||
                field === "sizes"
                    ? []
                    : null
            );
        }
    }

    // =====================================================
    // AUTO INFER STYLES
    // =====================================================

    if (!confirmed.has("styles")) {
        const stylesWereAutoGenerated =
            oldSources.styles === "rule";

        const stylesAreEmpty = !hasValue(merged.styles);

        /*
         * Chỉ suy luận khi:
         * - Styles trước đó do hệ thống tự tạo.
         * - Hoặc chưa có styles.
         *
         * Không ghi đè styles từ import hoặc nguồn khác
         * đang có giá trị.
         */
        if (stylesWereAutoGenerated || stylesAreEmpty) {
            const inferredStyles = inferStylesFromGarmentType(
                merged.garment_type
            );

            if (inferredStyles.length) {
                merged.styles = inferredStyles;
                nextSources.styles = "rule";
                nextConfidence.styles = 0.75;
            } else if (stylesAreEmpty) {
                merged.styles = [];
            }
        }
    }

    // =====================================================
    // CONFIDENCE SCORE
    // =====================================================

    const knownFields = analyzer.FIELD_NAMES.filter(
        field => hasValue(merged[field])
    );

    const scoreValues = knownFields.map(field => {
        const score = Number(nextConfidence[field] || 0);

        return Number.isFinite(score)
            ? score
            : 0;
    });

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

        // -------------------------------------------------
        // ANALYZE AND MERGE
        // -------------------------------------------------

        const analysis = analyzer.analyzeProduct(product);
        const merged = mergeAnalysis(existing, analysis);

        const knownFields = analyzer.FIELD_NAMES.filter(
            field => hasValue(merged[field])
        );

        const confirmedFields = Array.isArray(
            merged.confirmed_fields
        )
            ? merged.confirmed_fields
            : [];

        const allFieldsConfirmed =
            analyzer.FIELD_NAMES.every(field =>
                confirmedFields.includes(field)
            );

        const reviewStatus = allFieldsConfirmed
            ? "confirmed"
            : knownFields.length
                ? "needs_review"
                : "not_reviewed";

        const analysisStatus = knownFields.length
            ? "partial"
            : "completed";

        // -------------------------------------------------
        // BUILD DATABASE VALUES
        // -------------------------------------------------

        const jsonFields = [
            "colors",
            "styles",
            "body_shapes",
            "skin_tones",
            "sizes"
        ];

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
                jsonFields.includes(field)
            ) {
                return json(value ?? (
                    jsonFields.includes(field) ? [] : {}
                ));
            }

            return value ?? null;
        });

        // -------------------------------------------------
        // UPDATE EXISTING METADATA
        // -------------------------------------------------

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
            // -------------------------------------------------
            // INSERT NEW METADATA
            // -------------------------------------------------

            const columns = [
                "affiliate_product_id",
                ...fields,
                "analysis_status",
                "review_status",
                "confidence_score",
                "analyzer_version",
                "analyzed_at"
            ];

            await connection.query(
                `INSERT INTO affiliate_product_fashion (
                    ${columns.map(field => `\`${field}\``).join(", ")}
                 ) VALUES (
                    ${columns.map(() => "?").join(", ")}
                 )`,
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

        // -------------------------------------------------
        // ANALYSIS LOG
        // -------------------------------------------------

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

        // -------------------------------------------------
        // COMPLETE JOB
        // -------------------------------------------------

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

        // -------------------------------------------------
        // UPDATE JOB RETRY STATUS
        // -------------------------------------------------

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

        // Không ghi đè dữ liệu Fashion hiện tại.
        // Chỉ cập nhật trạng thái lỗi nếu đã hết lượt thử.
        if (exhausted) {
            await db.query(
                `UPDATE affiliate_product_fashion
                 SET
                    analysis_error = ?
                 WHERE affiliate_product_id = ?`,
                [
                    message,
                    job.affiliate_product_id
                ]
            );
        }

        // -------------------------------------------------
        // FAILURE LOG
        // -------------------------------------------------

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
    renewJobLock,
    processJob,
    processNextJob,
    inferStylesFromGarmentType,
    backfillFashionStyles,
};