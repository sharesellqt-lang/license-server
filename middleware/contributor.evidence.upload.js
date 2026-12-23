
"use strict";

const multer = require("multer");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const uploadDir = path.join(
    require("os").tmpdir(),
    "sharesell-contributor-evidence"
);

const MAX_FILE_SIZE = 5 * 1024 * 1024;
const MAX_FILES = 10;

const ALLOWED_TYPES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp"
]);

// ========================================
// INITIALIZE TEMP DIRECTORY
// Description: Tạo thư mục lưu ảnh tạm.
// ========================================
fs.mkdirSync(uploadDir, { recursive: true });

// ========================================
// FILE STORAGE
// Description: Lưu từng ảnh tạm bằng UUID.
// ========================================
const storage = multer.diskStorage({
    destination(req, file, callback) {
        callback(null, uploadDir);
    },

    filename(req, file, callback) {
        const extension = {
            "image/jpeg": ".jpg",
            "image/png": ".png",
            "image/webp": ".webp"
        }[file.mimetype];

        if (!extension) {
            return callback(
                new Error("INVALID_EVIDENCE_TYPE")
            );
        }

        callback(
            null,
            `${crypto.randomUUID()}${extension}`
        );
    }
});

// ========================================
// FILE FILTER
// Description: Chỉ nhận ảnh được hỗ trợ.
// ========================================
function fileFilter(req, file, callback) {
    if (!ALLOWED_TYPES.has(file.mimetype)) {
        return callback(
            new Error("INVALID_EVIDENCE_TYPE")
        );
    }

    callback(null, true);
}

// ========================================
// UPLOAD CONFIGURATION
// Description: Mỗi submission nhận tối đa 10 ảnh.
// ========================================
const uploadEvidence = multer({
    storage,
    fileFilter,
    limits: {
        fileSize: MAX_FILE_SIZE,
        files: MAX_FILES,
        fields: 10
    }
}).array("evidence", MAX_FILES);

// ========================================
// ERROR HANDLER
// Description: Chuẩn hóa lỗi upload.
// ========================================
function handleEvidenceUpload(req, res, next) {
    uploadEvidence(req, res, err => {
        if (!err) {
            return next();
        }

        if (err instanceof multer.MulterError) {
            if (err.code === "LIMIT_FILE_SIZE") {
                err.code = "EVIDENCE_FILE_TOO_LARGE";
            } else if (
                err.code === "LIMIT_FILE_COUNT" ||
                err.code === "LIMIT_UNEXPECTED_FILE"
            ) {
                err.code = "EVIDENCE_FILE_LIMIT";
            }
        }

        next(err);
    });
}

module.exports = {
    handleEvidenceUpload,
    uploadDir,
    MAX_FILE_SIZE,
    MAX_FILES,
    ALLOWED_TYPES
};
