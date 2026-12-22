
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const storageService = require("./marketplace.storage.service");
const scannerService = require("./marketplace.scanner.service");

const {
    uploadDir,
    MAX_FILE_SIZE,
    ALLOWED_TYPES
} = require("../middleware/contributor.evidence.upload");

const STORAGE_PROVIDER = (
    process.env.STORAGE_PROVIDER || "local"
).toLowerCase();

const STORAGE_PREFIX = "contributor/evidence/";

const MIME_EXTENSIONS = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp"
};

// ========================================
// VALIDATE FILE SIGNATURE
// Description: Kiểm tra chữ ký thực tế của ảnh.
// ========================================
async function validateFileSignature(file) {
    if (!file || !file.path) {
        throw new Error("EVIDENCE_FILE_REQUIRED");
    }

    if (!ALLOWED_TYPES.has(file.mimetype)) {
        throw new Error("INVALID_EVIDENCE_TYPE");
    }

    const stat = await fs.promises.stat(file.path);

    if (!stat.isFile() || stat.size < 1) {
        throw new Error("INVALID_EVIDENCE_FILE");
    }

    if (stat.size > MAX_FILE_SIZE) {
        throw new Error("EVIDENCE_FILE_TOO_LARGE");
    }

    const handle = await fs.promises.open(file.path, "r");

    try {
        const buffer = Buffer.alloc(12);

        const { bytesRead } = await handle.read(
            buffer,
            0,
            buffer.length,
            0
        );

        const header = buffer.subarray(0, bytesRead);

        const isJpeg =
            header.length >= 3 &&
            header[0] === 0xff &&
            header[1] === 0xd8 &&
            header[2] === 0xff;

        const isPng =
            header.length >= 8 &&
            header.subarray(0, 8).equals(
                Buffer.from([
                    0x89, 0x50, 0x4e, 0x47,
                    0x0d, 0x0a, 0x1a, 0x0a
                ])
            );

        const isWebp =
            header.length >= 12 &&
            header.toString("ascii", 0, 4) === "RIFF" &&
            header.toString("ascii", 8, 12) === "WEBP";

        const valid =
            (file.mimetype === "image/jpeg" && isJpeg) ||
            (file.mimetype === "image/png" && isPng) ||
            (file.mimetype === "image/webp" && isWebp);

        if (!valid) {
            throw new Error("INVALID_EVIDENCE_SIGNATURE");
        }

        return {
            fileSize: stat.size,
            mimeType: file.mimetype
        };

    } finally {
        await handle.close();
    }
}

// ========================================
// HASH FILE
// Description: Tính SHA-256 của ảnh.
// ========================================
async function hashFile(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash("sha256");
        const stream = fs.createReadStream(filePath);

        stream.on("error", reject);

        stream.on("data", chunk => {
            hash.update(chunk);
        });

        stream.on("end", () => {
            resolve(hash.digest("hex"));
        });
    });
}

// ========================================
// BUILD STORAGE KEY
// Description: Tạo đường dẫn object riêng biệt.
// ========================================
function createStorageKey(mimeType) {
    const extension = MIME_EXTENSIONS[mimeType];

    if (!extension) {
        throw new Error("INVALID_EVIDENCE_TYPE");
    }

    return (
        STORAGE_PREFIX +
        crypto.randomUUID() +
        extension
    );
}

// ========================================
// UPLOAD EVIDENCE OBJECT
// Description: Upload ảnh lên local hoặc R2.
// Returns: Metadata và thông tin cleanup.
// ========================================
async function uploadEvidenceObject(file) {
    let storageKey = null;
    let uploaded = false;

    try {
        if (!["local", "r2"].includes(STORAGE_PROVIDER)) {
            throw new Error("INVALID_STORAGE_PROVIDER");
        }

        const validation = await validateFileSignature(file);
        const fileHash = await hashFile(file.path);

        storageKey = createStorageKey(validation.mimeType);

        await storageService.uploadObject({
            key: storageKey,
            body: fs.createReadStream(file.path),
            contentType: validation.mimeType,
            contentLength: validation.fileSize,
            metadata: {
                sha256: fileHash
            }
        });

        uploaded = true;

        return {
            metadata: {
                originalName: path.basename(
                    file.originalname || "evidence"
                ).slice(0, 255),

                storageKey,
                storageProvider: STORAGE_PROVIDER,
                mimeType: validation.mimeType,
                fileSize: validation.fileSize,
                fileHash
            },

            cleanup: async () => {
                if (!uploaded) return;

                await storageService.deleteObject(
                    storageKey,
                    STORAGE_PROVIDER
                );

                uploaded = false;
            }
        };

    } catch (err) {
        if (uploaded && storageKey) {
            try {
                await storageService.deleteObject(
                    storageKey,
                    STORAGE_PROVIDER
                );
            } catch (cleanupError) {
                console.error(
                    "[CONTRIBUTOR EVIDENCE CLEANUP]",
                    cleanupError
                );
            }
        }

        throw err;
    }
}

// ========================================
// INSERT EVIDENCE METADATA
// Description: Lưu metadata và tạo scan job.
// Must use the caller's database transaction.
// ========================================
async function insertEvidenceMetadata(
    conn,
    submissionId,
    metadata
) {
    if (!conn || !submissionId || !metadata) {
        throw new Error("INVALID_EVIDENCE_CONFIG");
    }

    const [result] = await conn.execute(
        `INSERT INTO contributor_submission_files (
            submission_id,
            original_name,
            storage_key,
            storage_provider,
            mime_type,
            file_size,
            file_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
            submissionId,
            metadata.originalName,
            metadata.storageKey,
            metadata.storageProvider,
            metadata.mimeType,
            metadata.fileSize,
            metadata.fileHash
        ]
    );

    await scannerService.enqueueScan(
        conn,
        metadata.storageKey,
        1
    );

    return {
        id: Number(result.insertId),
        submissionId: Number(submissionId),
        storageKey: metadata.storageKey,
        storageProvider: metadata.storageProvider,
        mimeType: metadata.mimeType,
        fileSize: metadata.fileSize
    };
}

// ========================================
// REMOVE TEMP FILE
// Description: Xóa ảnh tạm sau khi xử lý.
// ========================================
async function removeTempFile(file) {
    if (!file || !file.path) return;

    const resolvedPath = path.resolve(file.path);
    const resolvedDir = path.resolve(uploadDir);

    if (
        resolvedPath !== resolvedDir &&
        !resolvedPath.startsWith(resolvedDir + path.sep)
    ) {
        throw new Error("INVALID_EVIDENCE_TEMP_PATH");
    }

    try {
        await fs.promises.unlink(resolvedPath);
    } catch (err) {
        if (err.code !== "ENOENT") {
            throw err;
        }
    }
}

/* =========================================
   GET CLEAN SUBMISSION EVIDENCE
   - Chỉ lấy ảnh đã được scanner xác nhận clean.
   - Đọc file từ Marketplace Storage.
   - Không trả storage_key ra API.
========================================= */
/* =========================================
   GET CLEAN SUBMISSION EVIDENCE
   - Chỉ lấy ảnh đã được scanner xác nhận clean.
   - Kiểm tra MIME, kích thước và storage provider.
   - Đọc file từ Marketplace Storage.
   - Không trả storage_key ra API.
========================================= */
async function getCleanEvidence(submissionId) {
    const id = Number(submissionId);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error("INVALID_SUBMISSION_ID");
    }

    const db = require("../db");

    const [rows] = await db.execute(
        `SELECT
            cf.id,
            cf.original_name,
            cf.storage_key,
            cf.storage_provider,
            cf.mime_type,
            cf.file_size,
            fs.scan_status

         FROM contributor_submission_files cf

         LEFT JOIN marketplace_file_scans fs
            ON fs.storage_key = cf.storage_key

         WHERE cf.submission_id = ?

         ORDER BY cf.id DESC
         LIMIT 1`,
        [id]
    );

    if (!rows.length) {
        throw new Error("EVIDENCE_NOT_FOUND");
    }

    const file = rows[0];

    if (file.scan_status !== "clean") {
        throw new Error("EVIDENCE_NOT_READY");
    }

    if (!["local", "r2"].includes(file.storage_provider)) {
        throw new Error("INVALID_STORAGE_PROVIDER");
    }

    if (!ALLOWED_TYPES.has(file.mime_type)) {
        throw new Error("INVALID_EVIDENCE_TYPE");
    }

    const fileSize = Number(file.file_size);

    if (
        !Number.isSafeInteger(fileSize) ||
        fileSize < 1 ||
        fileSize > MAX_FILE_SIZE
    ) {
        throw new Error("INVALID_EVIDENCE_FILE");
    }

    const object = await storageService.getObjectStream(
        file.storage_key,
        file.storage_provider
    );

    if (
        !object ||
        !object.body ||
        typeof object.body.pipe !== "function"
    ) {
        throw new Error("INVALID_EVIDENCE_FILE");
    }

    // Đối chiếu kích thước object thực tế với metadata trong DB.
    if (object.contentLength != null) {
        const actualSize = Number(object.contentLength);

        if (
            !Number.isSafeInteger(actualSize) ||
            actualSize !== fileSize
        ) {
            if (typeof object.body.destroy === "function") {
                object.body.destroy();
            }

            throw new Error("INVALID_EVIDENCE_FILE");
        }
    }

    return {
        stream: object.body,
        mimeType: file.mime_type,
        fileSize,
        originalName: file.original_name
    };
}

module.exports = {
    validateFileSignature,
    hashFile,
    uploadEvidenceObject,
    insertEvidenceMetadata,
    removeTempFile,
    getCleanEvidence
};
