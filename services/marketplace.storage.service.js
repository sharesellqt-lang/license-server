
"use strict";

const fs = require("fs");
const path = require("path");
const { pipeline } = require("stream/promises");
const {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    DeleteObjectCommand,
    CopyObjectCommand
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const { uploadDir } = require("../middleware/marketplace.product.upload");

const STORAGE_PROVIDER = String(
    process.env.STORAGE_PROVIDER || "local"
).toLowerCase();

let s3Client = null;

function validateProvider(provider) {
    const value = String(provider || "").toLowerCase();

    if (!["local", "r2"].includes(value)) {
        throw new Error("INVALID_MARKETPLACE_STORAGE_PROVIDER");
    }

    return value;
}

function getProvider(providerOverride = null) {
    if (providerOverride !== null && providerOverride !== undefined) {
        return validateProvider(providerOverride);
    }

    return validateProvider(STORAGE_PROVIDER);
}

function validateKey(key) {
    if (typeof key !== "string" || !key.trim()) {
        throw new Error("INVALID_STORAGE_KEY");
    }

    if (
        key.startsWith("/") ||
        key.includes("\\") ||
        key.includes("\0") ||
        key.split("/").some(part => part === ".." || part === ".")
    ) {
        throw new Error("INVALID_STORAGE_KEY");
    }

    return key;
}

function getLocalPath(key) {
    validateKey(key);

    const root = path.resolve(uploadDir);
    const target = path.resolve(root, ...key.split("/"));
    const relative = path.relative(root, target);

    if (
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
    ) {
        throw new Error("INVALID_STORAGE_PATH");
    }

    return target;
}

function getS3Config() {
    const endpoint = process.env.STORAGE_ENDPOINT;
    const bucket = process.env.STORAGE_BUCKET;
    const accessKeyId = process.env.STORAGE_ACCESS_KEY_ID;
    const secretAccessKey = process.env.STORAGE_SECRET_ACCESS_KEY;

    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
        throw new Error("R2_STORAGE_CONFIGURATION_INCOMPLETE");
    }

    return {
        endpoint,
        bucket,
        accessKeyId,
        secretAccessKey,
        region: process.env.STORAGE_REGION || "auto"
    };
}

function getS3Client() {
    if (s3Client) return s3Client;

    const config = getS3Config();

    s3Client = new S3Client({
        region: config.region,
        endpoint: config.endpoint,
        forcePathStyle: false,
        credentials: {
            accessKeyId: config.accessKeyId,
            secretAccessKey: config.secretAccessKey
        }
    });

    return s3Client;
}

// ========================================
// PRESIGNED UPLOAD URL
// ========================================
async function createPresignedUploadUrl({
    key,
    contentType,
    expiresIn = 900
}) {
    validateKey(key);

    if (getProvider() !== "r2") {
        throw new Error("R2_DIRECT_UPLOAD_NOT_AVAILABLE");
    }

    if (!contentType || typeof contentType !== "string") {
        throw new Error("INVALID_UPLOAD_CONTENT_TYPE");
    }

    const config = getS3Config();

    const command = new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        ContentType: contentType
    });

    const url = await getSignedUrl(
        getS3Client(),
        command,
        {
            expiresIn: Math.min(
                Math.max(Number(expiresIn) || 900, 60),
                3600
            )
        }
    );

    return {
        url,
        method: "PUT",
        headers: {
            "Content-Type": contentType
        },
        expiresIn
    };
}

// ========================================
// UPLOAD OBJECT
// Sử dụng provider mặc định.
// ========================================
async function uploadObject({
    key,
    body,
    contentType,
    contentLength,
    metadata
}) {
    validateKey(key);

    if (!body) {
        throw new Error("STORAGE_UPLOAD_BODY_REQUIRED");
    }

    const provider = getProvider();

    if (provider === "local") {
        const target = getLocalPath(key);

        await fs.promises.mkdir(path.dirname(target), {
            recursive: true
        });

        if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
            await fs.promises.writeFile(target, body);
        } else {
            await pipeline(body, fs.createWriteStream(target));
        }

        return {
            key,
            provider: "local"
        };
    }

    const config = getS3Config();

    await getS3Client().send(new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType || "application/octet-stream",
        ...(contentLength != null ? { ContentLength: contentLength } : {}),
        ...(metadata ? { Metadata: metadata } : {})
    }));

    return {
        key,
        provider: "r2"
    };
}

// ========================================
// GET OBJECT STREAM
//
// providerOverride cho phép đọc object theo
// storage_provider lưu trong database.
//
// Không truyền override:
//   dùng STORAGE_PROVIDER như trước.
//
// Truyền local/r2:
//   dùng chính xác provider được chỉ định.
// ========================================
async function getObjectStream(key, providerOverride = null) {
    validateKey(key);

    const provider = getProvider(providerOverride);

    if (provider === "local") {
        const target = getLocalPath(key);

        let stat;

        try {
            stat = await fs.promises.stat(target);
        } catch (err) {
            if (err.code === "ENOENT") {
                throw new Error("STORAGE_OBJECT_NOT_FOUND");
            }

            throw err;
        }

        if (!stat.isFile()) {
            throw new Error("STORAGE_OBJECT_NOT_FOUND");
        }

        return {
            body: fs.createReadStream(target),
            contentLength: stat.size,
            contentType: "application/octet-stream",
            lastModified: stat.mtime
        };
    }

    const config = getS3Config();

    let result;

    try {
        result = await getS3Client().send(
            new GetObjectCommand({
                Bucket: config.bucket,
                Key: key
            })
        );
    } catch (err) {
        if (
            err.name === "NoSuchKey" ||
            err.name === "NotFound" ||
            err.$metadata?.httpStatusCode === 404
        ) {
            throw new Error("STORAGE_OBJECT_NOT_FOUND");
        }

        throw err;
    }

    return {
        body: result.Body,
        contentLength: result.ContentLength,
        contentType: result.ContentType || "application/octet-stream",
        lastModified: result.LastModified,
        etag: result.ETag
    };
}

// ========================================
// GET OBJECT METADATA
// Hỗ trợ providerOverride.
// ========================================
async function getObjectMetadata(key, providerOverride = null) {
    validateKey(key);

    const provider = getProvider(providerOverride);

    if (provider === "local") {
        const target = getLocalPath(key);

        const stat = await fs.promises.stat(target);

        if (!stat.isFile()) {
            throw new Error("STORAGE_OBJECT_NOT_FOUND");
        }

        return {
            key,
            contentLength: stat.size,
            lastModified: stat.mtime
        };
    }

    const config = getS3Config();

    let result;

    try {
        result = await getS3Client().send(
            new HeadObjectCommand({
                Bucket: config.bucket,
                Key: key
            })
        );
    } catch (err) {
        if (
            err.name === "NotFound" ||
            err.name === "NoSuchKey" ||
            err.$metadata?.httpStatusCode === 404
        ) {
            throw new Error("STORAGE_OBJECT_NOT_FOUND");
        }

        throw err;
    }

    return {
        key,
        contentLength: result.ContentLength,
        contentType: result.ContentType,
        lastModified: result.LastModified,
        etag: result.ETag,
        metadata: result.Metadata
    };
}

// ========================================
// COPY OBJECT
// ========================================
async function copyObject(sourceKey, destinationKey) {
    validateKey(sourceKey);
    validateKey(destinationKey);

    const provider = getProvider();

    if (provider === "local") {
        const source = getLocalPath(sourceKey);
        const destination = getLocalPath(destinationKey);

        await fs.promises.mkdir(path.dirname(destination), {
            recursive: true
        });

        await fs.promises.copyFile(source, destination);

        return {
            key: destinationKey,
            provider: "local"
        };
    }

    const config = getS3Config();

    const encodedSource = sourceKey
        .split("/")
        .map(encodeURIComponent)
        .join("/");

    await getS3Client().send(new CopyObjectCommand({
        Bucket: config.bucket,
        Key: destinationKey,
        CopySource: `${config.bucket}/${encodedSource}`,
        MetadataDirective: "COPY"
    }));

    return {
        key: destinationKey,
        provider: "r2"
    };
}

// ========================================
// DELETE OBJECT
// ========================================
async function deleteObject(key, providerOverride = null) {
    validateKey(key);

    const provider = getProvider(providerOverride);

    if (provider === "local") {
        const target = getLocalPath(key);

        await fs.promises.rm(target, { force: true });

        return {
            key,
            provider: "local",
            deleted: true
        };
    }

    const config = getS3Config();

    await getS3Client().send(new DeleteObjectCommand({
        Bucket: config.bucket,
        Key: key
    }));

    return {
        key,
        provider: "r2",
        deleted: true
    };
}

// ========================================
// STORAGE INFO
// ========================================
function getStorageInfo() {
    return {
        provider: getProvider(),
        configured: getProvider() === "local"
            ? true
            : Boolean(
                process.env.STORAGE_ENDPOINT &&
                process.env.STORAGE_BUCKET &&
                process.env.STORAGE_ACCESS_KEY_ID &&
                process.env.STORAGE_SECRET_ACCESS_KEY
            )
    };
}

module.exports = {
    getProvider,
    getStorageInfo,
    createPresignedUploadUrl,
    uploadObject,
    getObjectStream,
    getObjectMetadata,
    copyObject,
    deleteObject
};
