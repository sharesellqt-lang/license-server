
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const storageService = require("./marketplace.storage.service");
const scannerService = require("./marketplace.scanner.service");

const {
    uploadDir,
    MAX_FILE_SIZE,
    MAX_FILES,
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
// Description: Upload một ảnh lên local hoặc R2.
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
// UPLOAD MULTIPLE EVIDENCE OBJECTS
// Description: Upload tối đa 10 ảnh; rollback nếu lỗi.
// ========================================
async function uploadEvidenceObjects(files) {
    if (!Array.isArray(files) || files.length < 1) {
        throw new Error("EVIDENCE_FILE_REQUIRED");
    }

    if (files.length > MAX_FILES) {
        throw new Error("EVIDENCE_FILE_LIMIT");
    }

    const uploadedItems = [];

    try {
        for (const file of files) {
            const item = await uploadEvidenceObject(file);
            uploadedItems.push(item);
        }

        return uploadedItems;

    } catch (err) {
        for (const item of uploadedItems.reverse()) {
            try {
                await item.cleanup();
            } catch (cleanupError) {
                console.error(
                    "[CONTRIBUTOR EVIDENCE BATCH CLEANUP]",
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
// INSERT MULTIPLE EVIDENCE METADATA
// Description: Lưu metadata và scan job cho từng ảnh.
// Must use the caller's database transaction.
// ========================================
async function insertEvidenceMetadataBatch(
    conn,
    submissionId,
    items
) {
    if (
        !conn ||
        !submissionId ||
        !Array.isArray(items) ||
        items.length < 1 ||
        items.length > MAX_FILES
    ) {
        throw new Error("INVALID_EVIDENCE_CONFIG");
    }

    const results = [];

    for (const item of items) {
        if (!item || !item.metadata) {
            throw new Error("INVALID_EVIDENCE_CONFIG");
        }

        const result = await insertEvidenceMetadata(
            conn,
            submissionId,
            item.metadata
        );

        results.push(result);
    }

    return results;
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

// ========================================
// REMOVE MULTIPLE TEMP FILES
// Description: Xóa toàn bộ ảnh tạm của request.
// ========================================
async function removeTempFiles(files) {
    if (!Array.isArray(files)) return;

    const results = await Promise.allSettled(
        files.map(file => removeTempFile(file))
    );

    for (const result of results) {
        if (result.status === "rejected") {
            console.error(
                "[CONTRIBUTOR EVIDENCE TEMP CLEANUP]",
                result.reason
            );
        }
    }
}

// ========================================
// GET CLEAN EVIDENCE ROWS
// Description: Lấy metadata ảnh đã scan clean.
// ========================================
// ========================================
// GET EVIDENCE ROWS
// Description: Lấy metadata tất cả ảnh của một bài nộp.
// Includes pending, clean and rejected scan states.
// ========================================
async function getCleanEvidenceRows(submissionId, single = false) {
    const id = Number(submissionId);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error("INVALID_SUBMISSION_ID");
    }

    const db = require("../db");

    const limit = single ? "LIMIT 1" : "";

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

         ORDER BY cf.id ASC
         ${limit}`,
        [id]
    );

    // Không có ảnh là danh sách rỗng, không phải lỗi 404.
    return rows;
}

// ========================================
// GET CLEAN EVIDENCE LIST
// Description: Lấy danh sách metadata ảnh clean của một bài nộp.
// Returns: Danh sách ảnh, không trả về storage_key.
// ========================================
// ========================================
// GET CLEAN EVIDENCE LIST
// Description: Trả danh sách ảnh và trạng thái quét.
// ========================================
async function getCleanEvidenceList(submissionId) {
    const rows = await getCleanEvidenceRows(submissionId);

    return rows.map(file => ({
        id: Number(file.id),
        originalName: file.original_name,
        mimeType: file.mime_type,
        fileSize: Number(file.file_size),
        scanStatus: file.scan_status || "pending"
    }));
}
// ========================================
// GET CLEAN EVIDENCE BY ID
// Description: Mở một ảnh clean thuộc đúng bài nộp.
// Returns: Stream ảnh và metadata.
// ========================================
async function getCleanEvidenceById(submissionId, fileId) {
    const id = Number(fileId);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error("INVALID_EVIDENCE_ID");
    }

    const rows = await getCleanEvidenceRows(submissionId);

    const file = rows.find(item => Number(item.id) === id);

    if (!file) {
        throw new Error("EVIDENCE_NOT_FOUND");
    }

    return openCleanEvidenceObject(file);
}
// ========================================
// OPEN CLEAN EVIDENCE OBJECT
// Description: Kiểm tra metadata và mở stream ảnh.
// ========================================
async function openCleanEvidenceObject(file) {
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
        id: Number(file.id),
        stream: object.body,
        mimeType: file.mime_type,
        fileSize,
        originalName: file.original_name
    };
}

// ========================================
// GET CLEAN SUBMISSION EVIDENCES
// Description: Lấy tất cả ảnh clean của một bài nộp.
// ========================================
async function getCleanEvidences(submissionId) {
    const rows = await getCleanEvidenceRows(submissionId);

    const evidences = [];

    try {
        for (const file of rows) {
            const evidence = await openCleanEvidenceObject(file);
            evidences.push(evidence);
        }

        return evidences;

    } catch (err) {
        for (const evidence of evidences) {
            if (
                evidence.stream &&
                typeof evidence.stream.destroy === "function"
            ) {
                evidence.stream.destroy();
            }
        }

        throw err;
    }
}

// ========================================
// GET CLEAN SUBMISSION EVIDENCE
// Description: Tương thích với route cũ chỉ đọc một ảnh.
// ========================================
async function getCleanEvidence(submissionId) {
    const rows = await getCleanEvidenceRows(submissionId, true);
    return openCleanEvidenceObject(rows[0]);
}

module.exports = {
    validateFileSignature,
    hashFile,

    uploadEvidenceObject,
    uploadEvidenceObjects,

    insertEvidenceMetadata,
    insertEvidenceMetadataBatch,

    removeTempFile,
    removeTempFiles,

    getCleanEvidence,
    getCleanEvidences,
    getCleanEvidenceList,
    getCleanEvidenceById
};
