
"use strict";

const crypto = require("crypto");
const db = require("../db");
const storageService = require("./marketplace.storage.service");

const LEASE_MINUTES = 10;
const RETRY_DELAY_MINUTES = 2;
const MAX_ERROR_LENGTH = 100;
const MAX_DETAILS_LENGTH = 10000;

function hashToken(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
}

function generateToken() {
    return crypto.randomBytes(32).toString("hex");
}

function safeText(value, maxLength) {
    if (typeof value !== "string") return null;
    return value.trim().slice(0, maxLength) || null;
}

function validHash(value) {
    return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

// ========================================
// REGISTER SCANNER
// ========================================
async function registerScanner({
    scannerName,
    scannerType = "home",
    platform = null,
    maxConcurrency = 1
}) {
    const name = safeText(scannerName, 100);

    if (!name || !["home", "vps", "other"].includes(scannerType)) {
        throw new Error("INVALID_SCANNER_CONFIG");
    }

    const concurrency = Number(maxConcurrency);

    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
        throw new Error("INVALID_SCANNER_CONCURRENCY");
    }

    const token = generateToken();

    const [result] = await db.execute(
        `INSERT INTO marketplace_scanners
        (scanner_name, scanner_type, auth_token_hash,
         platform, max_concurrency, status)
        VALUES (?, ?, ?, ?, ?, 'registered')`,
        [
            name,
            scannerType,
            hashToken(token),
            safeText(platform, 50),
            concurrency
        ]
    );

    return {
        scannerId: result.insertId,
        scannerName: name,
        token
    };
}

// ========================================
// AUTHENTICATE SCANNER
// ========================================
async function authenticateScanner(token) {
    if (
        typeof token !== "string" ||
        !/^[a-f0-9]{64}$/i.test(token)
    ) {
        return null;
    }

    const [rows] = await db.execute(
        `SELECT id, scanner_name, scanner_type,
                status, max_concurrency
         FROM marketplace_scanners
         WHERE auth_token_hash = ?
         LIMIT 1`,
        [hashToken(token)]
    );

    const scanner = rows[0];

    if (!scanner || scanner.status === "disabled") {
        return null;
    }

    return scanner;
}

// ========================================
// HEARTBEAT
// ========================================
async function heartbeat(scannerId, data = {}) {
    const [result] = await db.execute(
        `UPDATE marketplace_scanners
         SET status = 'online',
             platform = COALESCE(?, platform),
             worker_version = COALESCE(?, worker_version),
             clamav_version = COALESCE(?, clamav_version),
             signature_version = COALESCE(?, signature_version),
             last_seen_at = NOW()
         WHERE id = ?
           AND status != 'disabled'`,
        [
            safeText(data.platform, 50),
            safeText(data.workerVersion, 50),
            safeText(data.clamavVersion, 100),
            safeText(data.signatureVersion, 100),
            scannerId
        ]
    );

    if (result.affectedRows !== 1) {
        throw new Error("SCANNER_NOT_AVAILABLE");
    }

    return { success: true };
}

// ========================================
// DELIVERY FILE RELATION
//
// Product file:
//   marketplace_product_files
//
// Delivery file:
//   marketplace_delivery_files.product_file_id
//       -> marketplace_product_files.id
//
// Version file:
//   marketplace_delivery_version_files.storage_key
//       = marketplace_product_files.storage_key
//
// Delivery file được phép quét kể cả khi file sản phẩm
// gốc đã inactive, miễn còn liên kết delivery hợp lệ.
// ========================================

const VALID_FILE_SOURCE_SQL = `
    (
        EXISTS (
            SELECT 1
            FROM marketplace_product_files pf
            WHERE pf.storage_key = j.storage_key
              AND pf.storage_provider IN ('local', 'r2')
              AND (
                  pf.is_active = 1
                  OR EXISTS (
                      SELECT 1
                      FROM marketplace_delivery_files df
                      INNER JOIN marketplace_delivery_versions dv
                          ON dv.delivery_id = df.delivery_id
                      INNER JOIN marketplace_delivery_version_files vf
                          ON vf.version_id = dv.id
                         AND vf.storage_key = pf.storage_key
                      WHERE df.product_file_id = pf.id
                  )
              )
        )

        OR

        EXISTS (
            SELECT 1
            FROM contributor_submission_files cf
            INNER JOIN contributor_submissions cs
                ON cs.id = cf.submission_id
            WHERE cf.storage_key = j.storage_key
              AND cf.storage_provider IN ('local', 'r2')
        )
    )
`;
// ========================================
// RECOVER EXPIRED JOBS
// ========================================
async function recoverExpiredJobs(conn) {
    const [expiredJobs] = await conn.execute(
        `SELECT id, storage_key, scan_generation,
                attempts, max_attempts
         FROM marketplace_file_scan_jobs
         WHERE status = 'processing'
           AND lease_expires_at <= NOW()
         ORDER BY id ASC
         LIMIT 100
         FOR UPDATE`
    );

    for (const job of expiredJobs) {
        const terminal =
            Number(job.attempts) >= Number(job.max_attempts);

        if (terminal) {
            await conn.execute(
                `UPDATE marketplace_file_scan_jobs
                 SET status = 'failed',
                     scanner_id = NULL,
                     completed_at = NOW(),
                     lease_expires_at = NULL,
                     available_at = NOW(),
                     last_error_code = 'MAX_ATTEMPTS_EXCEEDED'
                 WHERE id = ?
                   AND status = 'processing'`,
                [job.id]
            );

            await conn.execute(
                `UPDATE marketplace_file_scans s
                 SET s.scan_status = 'error',
                     s.last_error_code = 'MAX_ATTEMPTS_EXCEEDED'
                 WHERE s.storage_key = ?
                   AND s.scan_status = 'pending'
                   AND NOT EXISTS (
                       SELECT 1
                       FROM marketplace_file_scan_jobs newer
                       WHERE newer.storage_key = s.storage_key
                         AND newer.scan_generation > ?
                   )`,
                [job.storage_key, job.scan_generation]
            );
        } else {
            await conn.execute(
                `UPDATE marketplace_file_scan_jobs
                 SET status = 'queued',
                     scanner_id = NULL,
                     started_at = NULL,
                     lease_expires_at = NULL,
                     available_at = DATE_ADD(
                         NOW(), INTERVAL ? MINUTE
                     ),
                     last_error_code = 'WORKER_LEASE_EXPIRED'
                 WHERE id = ?
                   AND status = 'processing'`,
                [RETRY_DELAY_MINUTES, job.id]
            );
        }
    }
}

// ========================================
// CLAIM JOB
//
// Chỉ claim queued.
// Không claim failed.
// Không reset attempts.
// Không claim file inactive không có delivery.
// ========================================
async function claimJob(scannerId) {
    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        const [scannerRows] = await conn.execute(
            `SELECT id, max_concurrency
             FROM marketplace_scanners
             WHERE id = ?
               AND status != 'disabled'
             FOR UPDATE`,
            [scannerId]
        );

        if (!scannerRows.length) {
            throw new Error("SCANNER_NOT_AVAILABLE");
        }

        await recoverExpiredJobs(conn);

        const [activeRows] = await conn.execute(
            `SELECT COUNT(*) AS total
             FROM marketplace_file_scan_jobs
             WHERE scanner_id = ?
               AND status = 'processing'
               AND lease_expires_at > NOW()`,
            [scannerId]
        );

        if (
            Number(activeRows[0].total) >=
            Number(scannerRows[0].max_concurrency)
        ) {
            await conn.commit();
            return null;
        }

        const [jobs] = await conn.execute(
            `SELECT
                j.id,
                j.storage_key,
                j.scan_generation,
                j.status
             FROM marketplace_file_scan_jobs j
             WHERE j.status = 'queued'
               AND j.attempts < j.max_attempts
               AND j.available_at <= NOW()
               AND ${VALID_FILE_SOURCE_SQL}
             ORDER BY
                j.available_at ASC,
                j.id ASC
             LIMIT 1
             FOR UPDATE`,
            []
        );

        if (!jobs.length) {
            await conn.commit();
            return null;
        }

        const job = jobs[0];

        const [claimed] = await conn.execute(
            `UPDATE marketplace_file_scan_jobs
             SET status = 'processing',
                 scanner_id = ?,
                 attempts = attempts + 1,
                 started_at = NOW(),
                 completed_at = NULL,
                 lease_expires_at = DATE_ADD(
                     NOW(), INTERVAL ? MINUTE
                 ),
                 last_error_code = NULL
             WHERE id = ?
               AND status = 'queued'
               AND attempts < max_attempts`,
            [
                scannerId,
                LEASE_MINUTES,
                job.id
            ]
        );

        if (claimed.affectedRows !== 1) {
            throw new Error("SCAN_JOB_NOT_AVAILABLE");
        }

        await conn.execute(
            `UPDATE marketplace_file_scans s
             SET s.scan_status = 'pending',
                 s.scan_attempts = s.scan_attempts + 1,
                 s.scan_started_at = NOW(),
                 s.last_error_code = NULL
             WHERE s.storage_key = ?
               AND NOT EXISTS (
                   SELECT 1
                   FROM marketplace_file_scan_jobs newer
                   WHERE newer.storage_key = s.storage_key
                     AND newer.scan_generation > ?
               )`,
            [
                job.storage_key,
                job.scan_generation
            ]
        );

        await conn.execute(
            `UPDATE marketplace_scanners
             SET last_job_at = NOW()
             WHERE id = ?`,
            [scannerId]
        );

        await conn.commit();

        return {
            jobId: Number(job.id),
            scanGeneration: Number(job.scan_generation),
            leaseMinutes: LEASE_MINUTES,
            fileEndpoint:
                `/api/marketplace/scanner/jobs/${job.id}/file`,
            renewEndpoint:
                `/api/marketplace/scanner/jobs/${job.id}/renew`
        };

    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
}

// ========================================
// RENEW JOB LEASE
// ========================================
async function renewJob(scannerId, jobId) {
    const [result] = await db.execute(
        `UPDATE marketplace_file_scan_jobs
         SET lease_expires_at = DATE_ADD(
             NOW(), INTERVAL ? MINUTE
         )
         WHERE id = ?
           AND scanner_id = ?
           AND status = 'processing'
           AND lease_expires_at > NOW()`,
        [LEASE_MINUTES, jobId, scannerId]
    );

    if (result.affectedRows !== 1) {
        throw new Error("SCAN_JOB_NOT_AVAILABLE");
    }

    return {
        success: true,
        leaseMinutes: LEASE_MINUTES
    };
}

// ========================================
// GET JOB FILE
//
// Provider được lấy từ product file gốc.
// Không sử dụng provider mặc định của server.
// ========================================
// ========================================
// GET JOB FILE
//
// Hỗ trợ:
// - Marketplace product files
// - Marketplace delivery files
// - Contributor submission evidence
//
// Provider được lấy từ metadata.
// Không sử dụng provider mặc định của server.
// ========================================
async function getJobFile(scannerId, jobId) {
    const [jobRows] = await db.execute(
        `SELECT storage_key
         FROM marketplace_file_scan_jobs
         WHERE id = ?
           AND scanner_id = ?
           AND status = 'processing'
           AND lease_expires_at > NOW()
         LIMIT 1`,
        [jobId, scannerId]
    );

    if (!jobRows.length) {
        throw new Error("SCAN_JOB_NOT_AVAILABLE");
    }

    const storageKey = jobRows[0].storage_key;

    const [providerRows] = await db.execute(
        `SELECT DISTINCT sources.storage_provider
         FROM (
             SELECT pf.storage_provider
             FROM marketplace_product_files pf
             WHERE pf.storage_key = ?
               AND (
                   pf.is_active = 1
                   OR EXISTS (
                       SELECT 1
                       FROM marketplace_delivery_files df
                       INNER JOIN marketplace_delivery_versions dv
                           ON dv.delivery_id = df.delivery_id
                       INNER JOIN marketplace_delivery_version_files vf
                           ON vf.version_id = dv.id
                          AND vf.storage_key = pf.storage_key
                       WHERE df.product_file_id = pf.id
                   )
               )

             UNION ALL

             SELECT cf.storage_provider
             FROM contributor_submission_files cf
             INNER JOIN contributor_submissions cs
                 ON cs.id = cf.submission_id
             WHERE cf.storage_key = ?
         ) AS sources`,
        [storageKey, storageKey]
    );

    if (!providerRows.length) {
        throw new Error("SCAN_FILE_SOURCE_NOT_FOUND");
    }

    if (providerRows.length !== 1) {
        throw new Error("SCAN_STORAGE_PROVIDER_CONFLICT");
    }

    const provider = providerRows[0].storage_provider;

    if (!["local", "r2"].includes(provider)) {
        throw new Error("SCAN_STORAGE_PROVIDER_MISSING");
    }

    return storageService.getObjectStream(storageKey, provider);
}

// ========================================
// GET EXPECTED SHA-256
// ========================================
// ========================================
// GET EXPECTED SHA-256
//
// Hỗ trợ:
// - Marketplace product files
// - Marketplace delivery version files
// - Contributor submission evidence
// ========================================
async function getExpectedFileHash(conn, storageKey) {
    const [rows] = await conn.execute(
        `SELECT
             CAST(file_hash AS CHAR CHARACTER SET ascii)
                 COLLATE ascii_bin AS file_hash
         FROM marketplace_product_files
         WHERE storage_key = ?

         UNION ALL

         SELECT
             CAST(file_hash AS CHAR CHARACTER SET ascii)
                 COLLATE ascii_bin AS file_hash
         FROM marketplace_delivery_version_files
         WHERE storage_key = ?

         UNION ALL

         SELECT
             CAST(file_hash AS CHAR CHARACTER SET ascii)
                 COLLATE ascii_bin AS file_hash
         FROM contributor_submission_files
         WHERE storage_key = ?`,
        [storageKey, storageKey, storageKey]
    );

    if (!rows.length) {
        throw new Error("SCAN_FILE_HASH_MISSING");
    }

    const hashes = rows.map(row => {
        if (!validHash(row.file_hash)) {
            throw new Error("SCAN_FILE_HASH_MISSING");
        }

        return row.file_hash.toLowerCase();
    });

    const expectedHash = hashes[0];

    if (hashes.some(hash => hash !== expectedHash)) {
        throw new Error("SCAN_FILE_HASH_CONFLICT");
    }

    return expectedHash;
}

// ========================================
// COMPLETE JOB
// ========================================
async function completeJob(scannerId, jobId, data = {}) {
    const result = data.result;

    if (!["clean", "infected"].includes(result)) {
        throw new Error("INVALID_SCAN_RESULT");
    }

    if (!validHash(data.fileHash)) {
        throw new Error("INVALID_SCAN_FILE_HASH");
    }

    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        const [jobs] = await conn.execute(
            `SELECT id, storage_key, scan_generation
             FROM marketplace_file_scan_jobs
             WHERE id = ?
               AND scanner_id = ?
               AND status = 'processing'
               AND lease_expires_at > NOW()
             FOR UPDATE`,
            [jobId, scannerId]
        );

        if (!jobs.length) {
            throw new Error("SCAN_JOB_NOT_AVAILABLE");
        }

        const job = jobs[0];

        const [newerJobs] = await conn.execute(
            `SELECT id
             FROM marketplace_file_scan_jobs
             WHERE storage_key = ?
               AND scan_generation > ?
             LIMIT 1`,
            [job.storage_key, job.scan_generation]
        );

        if (newerJobs.length) {
            await conn.execute(
                `UPDATE marketplace_file_scan_jobs
                 SET status = 'cancelled',
                     scanner_id = NULL,
                     lease_expires_at = NULL,
                     completed_at = NOW(),
                     last_error_code = 'SCAN_GENERATION_SUPERSEDED'
                 WHERE id = ?`,
                [jobId]
            );

            await conn.commit();

            return {
                success: false,
                stale: true,
                jobId: Number(jobId)
            };
        }

        const expectedHash = await getExpectedFileHash(
            conn,
            job.storage_key
        );

        if (data.fileHash.toLowerCase() !== expectedHash) {
            throw new Error("SCAN_FILE_HASH_MISMATCH");
        }

        await conn.execute(
            `UPDATE marketplace_file_scan_jobs
             SET status = 'completed',
                 scan_result = ?,
                 completed_at = NOW(),
                 lease_expires_at = NULL,
                 last_error_code = NULL
             WHERE id = ?`,
            [result, jobId]
        );

        const [scanUpdate] = await conn.execute(
            `UPDATE marketplace_file_scans s
             SET s.scan_status = ?,
                 s.scan_engine = ?,
                 s.scan_signature_version = ?,
                 s.scanned_at = NOW(),
                 s.last_error_code = NULL,
                 s.scan_details = ?
             WHERE s.storage_key = ?
               AND NOT EXISTS (
                   SELECT 1
                   FROM marketplace_file_scan_jobs newer
                   WHERE newer.storage_key = s.storage_key
                     AND newer.scan_generation > ?
               )`,
            [
                result,
                safeText(data.scanEngine, 100) ||
                    safeText(data.clamavVersion, 100) ||
                    "Unknown",
                safeText(data.signatureVersion, 100),
                safeText(data.details, MAX_DETAILS_LENGTH),
                job.storage_key,
                job.scan_generation
            ]
        );

        if (scanUpdate.affectedRows !== 1) {
            throw new Error("SCAN_RECORD_NOT_FOUND");
        }

        await conn.commit();

        return {
            success: true,
            jobId: Number(jobId),
            result
        };

    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
}

// ========================================
// FAIL JOB
// Retry tối đa theo max_attempts.
// ========================================
async function failJob(scannerId, jobId, errorCode) {
    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        const [jobs] = await conn.execute(
            `SELECT id, storage_key, scan_generation,
                    attempts, max_attempts
             FROM marketplace_file_scan_jobs
             WHERE id = ?
               AND scanner_id = ?
               AND status = 'processing'
               AND lease_expires_at > NOW()
             FOR UPDATE`,
            [jobId, scannerId]
        );

        if (!jobs.length) {
            throw new Error("SCAN_JOB_NOT_AVAILABLE");
        }

        const job = jobs[0];

        const terminal =
            Number(job.attempts) >= Number(job.max_attempts);

        const safeCode =
            safeText(errorCode, MAX_ERROR_LENGTH) || "SCAN_FAILED";

        await conn.execute(
            `UPDATE marketplace_file_scan_jobs
             SET status = ?,
                 scanner_id = NULL,
                 available_at = DATE_ADD(
                     NOW(), INTERVAL ? MINUTE
                 ),
                 started_at = NULL,
                 lease_expires_at = NULL,
                 completed_at = IF(? = 1, NOW(), NULL),
                 last_error_code = ?
             WHERE id = ?`,
            [
                terminal ? "failed" : "queued",
                RETRY_DELAY_MINUTES,
                terminal ? 1 : 0,
                safeCode,
                jobId
            ]
        );

        await conn.execute(
            `UPDATE marketplace_file_scans s
             SET s.scan_status = ?,
                 s.last_error_code = ?
             WHERE s.storage_key = ?
               AND NOT EXISTS (
                   SELECT 1
                   FROM marketplace_file_scan_jobs newer
                   WHERE newer.storage_key = s.storage_key
                     AND newer.scan_generation > ?
               )`,
            [
                terminal ? "error" : "pending",
                safeCode,
                job.storage_key,
                job.scan_generation
            ]
        );

        await conn.commit();

        return {
            success: true,
            retryScheduled: !terminal,
            terminal
        };

    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
}

// ========================================
// ENQUEUE SCAN
// ========================================
async function enqueueScan(conn, storageKey, generation = 1) {
    if (
        typeof storageKey !== "string" ||
        !storageKey.trim() ||
        !Number.isInteger(Number(generation)) ||
        Number(generation) < 1
    ) {
        throw new Error("INVALID_SCAN_CONFIG");
    }

    const key = storageKey.trim();
    const gen = Number(generation);

    await conn.execute(
        `INSERT IGNORE INTO marketplace_file_scans
            (storage_key, scan_status, scan_attempts)
         VALUES (?, 'pending', 0)`,
        [key]
    );

    const [insertResult] = await conn.execute(
        `INSERT IGNORE INTO marketplace_file_scan_jobs
            (storage_key, scan_generation, status)
         VALUES (?, ?, 'queued')`,
        [key, gen]
    );

    if (insertResult.affectedRows !== 1) {
        return {
            created: false,
            storageKey: key,
            generation: gen
        };
    }

    await conn.execute(
        `UPDATE marketplace_file_scan_jobs
         SET status = 'cancelled',
             scanner_id = NULL,
             lease_expires_at = NULL,
             completed_at = NOW(),
             last_error_code = 'SCAN_GENERATION_SUPERSEDED'
         WHERE storage_key = ?
           AND scan_generation < ?
           AND status IN ('queued', 'processing')`,
        [key, gen]
    );

    await conn.execute(
        `UPDATE marketplace_file_scans
         SET scan_status = 'pending',
             scan_engine = NULL,
             scan_signature_version = NULL,
             scan_started_at = NULL,
             scanned_at = NULL,
             last_error_code = NULL,
             scan_details = NULL
         WHERE storage_key = ?`,
        [key]
    );

    return {
        created: true,
        storageKey: key,
        generation: gen
    };
}

module.exports = {
    registerScanner,
    authenticateScanner,
    heartbeat,
    claimJob,
    renewJob,
    getJobFile,
    completeJob,
    failJob,
    enqueueScan
};
