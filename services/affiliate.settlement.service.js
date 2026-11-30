
"use strict";

const crypto = require("crypto");
const db = require("../db");

const MAX_IMPORT_ROWS = 5000;

const REPORTS = {
    payment_bill: {
        required: [
            "bill_cycle",
            "currency",
            "approved_commission",
            "payment_advice_id",
            "payment_bill_period",
            "payment_status"
        ]
    },
    payment_advice: {
        required: [
            "payment_advice_id",
            "payment_status",
            "invoice_status",
            "final_amount",
            "payment_period",
            "payment_advice_generated_time",
            "payment_advice_status_update_time"
        ]
    }
};

const HEADER_ALIASES = {
    bill_cycle: ["bill_cycle"],
    currency: ["currency"],
    approved_commission: ["approved_commission"],
    payment_advice_id: ["payment_advice_id"],
    payment_bill_period: ["payment_bill_period"],
    payment_status: ["payment_status"],
    invoice_status: ["invoice_status"],
    final_amount: ["final_amount"],
    payment_period: ["payment_period"],
    payment_advice_generated_time: [
        "payment_advice_generated_time"
    ],
    payment_advice_status_update_time: [
        "payment_advice_status_update_time"
    ]
};

function normalizeText(value) {
    if (value === undefined || value === null) return null;

    const result = String(value).trim();

    if (!result || ["-", "—", "N/A", "NULL"].includes(result.toUpperCase())) {
        return null;
    }

    return result;
}

function normalizeHeaders(headers) {
    return new Set(
        (headers || []).map(value => String(value).trim().toLowerCase())
    );
}

function detectReportType(headers) {
    const available = normalizeHeaders(headers);

    const matches = Object.entries(REPORTS).filter(([type, config]) =>
        config.required.every(header => {
            const aliases = HEADER_ALIASES[header] || [header];
            return aliases.some(alias => available.has(alias));
        })
    );

    if (matches.length === 0) {
        const error = new Error("AFFILIATE_SETTLEMENT_HEADERS_INVALID");
        error.details = {
            receivedHeaders: headers || [],
            expected: {
                payment_bill: REPORTS.payment_bill.required,
                payment_advice: REPORTS.payment_advice.required
            }
        };
        throw error;
    }

    if (matches.length > 1) {
        throw new Error("AFFILIATE_SETTLEMENT_REPORT_TYPE_AMBIGUOUS");
    }

    return matches[0][0];
}

function normalizeRow(row) {
    const result = {};

    for (const [key, value] of Object.entries(row || {})) {
        if (key === "__rowNumber") continue;

        const normalizedKey = String(key)
            .trim()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "_")
            .replace(/^_+|_+$/g, "");

        result[normalizedKey] = normalizeText(value);
    }

    return result;
}

function pick(row, key) {
    const aliases = HEADER_ALIASES[key] || [key];

    for (const alias of aliases) {
        if (row[alias] !== undefined) {
            return row[alias];
        }
    }

    return null;
}

function parseDecimal(value, field, required = false) {
    const raw = normalizeText(value);

    if (raw === null) {
        if (required) {
            throw new Error(`AFFILIATE_SETTLEMENT_${field.toUpperCase()}_REQUIRED`);
        }
        return null;
    }

    let normalized = raw.replace(/\s/g, "");

    // Hỗ trợ định dạng số có dấu phân cách hàng nghìn.
    if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(normalized)) {
        normalized = normalized.replace(/,/g, "");
    } else if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(normalized)) {
        normalized = normalized.replace(/\./g, "").replace(",", ".");
    } else if (/^-?\d+,\d{1,2}$/.test(normalized)) {
        normalized = normalized.replace(",", ".");
    }

    if (!/^-?\d+(\.\d{1,2})?$/.test(normalized)) {
        throw new Error(`AFFILIATE_SETTLEMENT_${field.toUpperCase()}_INVALID`);
    }

    const number = Number(normalized);

    if (!Number.isFinite(number)) {
        throw new Error(`AFFILIATE_SETTLEMENT_${field.toUpperCase()}_INVALID`);
    }

    return number.toFixed(2);
}

function parseDate(value, field) {
    const raw = normalizeText(value);
    if (!raw) return null;

    // Parser có thể trả Date dưới dạng ISO string.
    const normalized = raw.replace("T", " ").replace(/Z$/, "");

    if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
        return `${normalized} 00:00:00`;
    }

    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(normalized)) {
        return normalized.length === 16
            ? `${normalized}:00`
            : normalized;
    }

    const date = new Date(raw);

    if (Number.isNaN(date.getTime())) {
        throw new Error(`AFFILIATE_SETTLEMENT_${field.toUpperCase()}_INVALID`);
    }

    return date.toISOString().slice(0, 19).replace("T", " ");
}

function sha256(value) {
    return crypto
        .createHash("sha256")
        .update(value)
        .digest("hex");
}

function buildSettlementRow(row, reportType) {
    const normalized = normalizeRow(row);

    const data = {
        reportType,
        paymentAdviceId: pick(normalized, "payment_advice_id"),
        billCycle: null,
        currency: null,
        approvedCommission: null,
        paymentBillPeriod: null,
        paymentStatus: pick(normalized, "payment_status"),
        invoiceStatus: null,
        finalAmount: null,
        paymentPeriod: null,
        adviceGeneratedAt: null,
        statusUpdatedAt: null
    };

    if (reportType === "payment_bill") {
        data.billCycle = pick(normalized, "bill_cycle");
        data.currency = pick(normalized, "currency");
        data.approvedCommission = parseDecimal(
            pick(normalized, "approved_commission"),
            "approved_commission",
            false
        );
        data.paymentBillPeriod = pick(normalized, "payment_bill_period");
    }

    if (reportType === "payment_advice") {
        data.invoiceStatus = pick(normalized, "invoice_status");
        data.finalAmount = parseDecimal(
            pick(normalized, "final_amount"),
            "final_amount",
            false
        );
        data.paymentPeriod = pick(normalized, "payment_period");
        data.adviceGeneratedAt = parseDate(
            pick(normalized, "payment_advice_generated_time"),
            "advice_generated_time"
        );
        data.statusUpdatedAt = parseDate(
            pick(normalized, "payment_advice_status_update_time"),
            "status_updated_time"
        );
    }


    if (data.currency && !/^[A-Za-z]{3,10}$/.test(data.currency)) {
        throw new Error("AFFILIATE_SETTLEMENT_CURRENCY_INVALID");
    }

    data.rawData = row;
    data.sourceRowNumber = Number(row.__rowNumber || 0);

    // Bao gồm vị trí dòng để không gộp nhầm hai dòng giống nhau
    // nhưng xuất hiện riêng biệt trong cùng một báo cáo.
    data.sourceRecordHash = sha256(
        JSON.stringify({
            reportType,
            sourceRowNumber: data.sourceRowNumber,
            rawData: row
        })
    );

    return data;
}

async function resolveNetwork(conn, networkCode = "lazada") {
    const code = String(networkCode || "lazada").trim().toLowerCase();

    const [rows] = await conn.execute(
        `SELECT id, code, name
         FROM affiliate_networks
         WHERE code = ? AND status = 'active'
         LIMIT 1`,
        [code]
    );

    if (!rows.length) {
        throw new Error("AFFILIATE_NETWORK_NOT_FOUND");
    }

    return rows[0];
}

function validateParsedFile(parsed) {
    if (!parsed || !Array.isArray(parsed.rows) ||
        !Array.isArray(parsed.headers)) {
        throw new Error("AFFILIATE_SETTLEMENT_IMPORT_DATA_REQUIRED");
    }

    if (parsed.rows.length > MAX_IMPORT_ROWS) {
        throw new Error("AFFILIATE_SETTLEMENT_IMPORT_TOO_MANY_ROWS");
    }

    if (!parsed.fileHash || !/^[a-f0-9]{64}$/i.test(parsed.fileHash)) {
        throw new Error("AFFILIATE_SETTLEMENT_FILE_HASH_INVALID");
    }

    return detectReportType(parsed.normalizedHeaders || parsed.headers);
}

async function previewSettlementReport(parsed, options = {}) {
    validateParsedFile(parsed);

    const reportType = detectReportType(
        parsed.normalizedHeaders || parsed.headers
    );

    const previewRows = [];
    const rowErrors = [];

    for (const row of parsed.rows) {
    try {
        const normalized = buildSettlementRow(row, reportType);

        if (previewRows.length < 10) {
            previewRows.push({
                rowNumber: normalized.sourceRowNumber,
                data: {
                    reportType: normalized.reportType,
                    paymentAdviceId: normalized.paymentAdviceId,
                    billCycle: normalized.billCycle,
                    currency: normalized.currency,
                    approvedCommission: normalized.approvedCommission,
                    paymentBillPeriod: normalized.paymentBillPeriod,
                    paymentStatus: normalized.paymentStatus,
                    invoiceStatus: normalized.invoiceStatus,
                    finalAmount: normalized.finalAmount,
                    paymentPeriod: normalized.paymentPeriod,
                    adviceGeneratedAt: normalized.adviceGeneratedAt,
                    statusUpdatedAt: normalized.statusUpdatedAt
                }
            });
        }
    } catch (error) {
        rowErrors.push({
            rowNumber: Number(row.__rowNumber || 0),
            code: error.message
        });
    }
}
    const [existing] = await db.execute(
        `SELECT id, report_type, status, created_at
         FROM affiliate_settlement_imports
         WHERE network_id = (
             SELECT id FROM affiliate_networks
             WHERE code = ? LIMIT 1
         )
         AND source_file_hash = ?
         LIMIT 1`,
        [
            String(options.networkCode || "lazada").trim().toLowerCase(),
            parsed.fileHash
        ]
    );

    return {
        reportType,
        fileName: parsed.fileName,
        fileType: parsed.fileType,
        fileSize: parsed.fileSize,
        fileHash: parsed.fileHash,
        sheetName: parsed.sheetName,
        headerRowNumber: parsed.headerRowNumber,
        headers: parsed.headers,
        normalizedHeaders: parsed.normalizedHeaders,
        totalRows: parsed.totalRows,
        previewRows,
        rowErrors,
        isEmpty: parsed.rows.length === 0,
        alreadyImported: existing.length > 0,
        existingImport: existing[0] || null
    };
}

function getSyncType(fileType) {
    return fileType === "csv" ? "csv_import" : "excel_import";
}


async function importSettlementReport(parsed, options = {}) {
    const reportType = validateParsedFile(parsed);
    const conn = await db.getConnection();

    let importId = null;
    let syncLogId = null;

    try {
        await conn.beginTransaction();

        const network = await resolveNetwork(
            conn,
            options.networkCode || "lazada"
        );

        const [existing] = await conn.execute(
            `SELECT id
             FROM affiliate_settlement_imports
             WHERE network_id = ?
               AND source_file_hash = ?
             LIMIT 1
             FOR UPDATE`,
            [network.id, parsed.fileHash]
        );

        if (existing.length) {
            throw new Error("AFFILIATE_SETTLEMENT_FILE_ALREADY_IMPORTED");
        }

        const status = parsed.rows.length === 0 ? "empty" : "importing";

        const [importResult] = await conn.execute(
            `INSERT INTO affiliate_settlement_imports (
                network_id,
                report_type,
                source_file_name,
                source_file_hash,
                file_size,
                sheet_name,
                header_row_number,
                total_rows,
                status,
                raw_headers,
                created_by,
                completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                network.id,
                reportType,
                parsed.fileName,
                parsed.fileHash,
                parsed.fileSize || 0,
                parsed.sheetName || null,
                parsed.headerRowNumber || null,
                parsed.rows.length,
                status,
                JSON.stringify(parsed.headers || []),
                options.createdBy || null,
                parsed.rows.length === 0 ? new Date() : null
            ]
        );

        importId = importResult.insertId;

        const [syncResult] = await conn.execute(
            `INSERT INTO affiliate_sync_logs (
                network_id,
                sync_type,
                data_type,
                status,
                total_rows,
                success_rows,
                failed_rows,
                created_by,
                started_at,
                completed_at
            ) VALUES (?, ?, 'settlements', 'running', ?, 0, 0, ?, NOW(), NULL)`,
            [
                network.id,
                getSyncType(parsed.fileType),
                parsed.rows.length,
                options.createdBy || null
            ]
        );

        syncLogId = syncResult.insertId;

        let importedRows = 0;
        let skippedRows = 0;
        const errors = [];

        for (const row of parsed.rows) {
            try {
                const data = buildSettlementRow(row, reportType);

                const [insertResult] = await conn.execute(
                    `INSERT INTO affiliate_settlement_import_rows (
                        import_id,
                        source_row_number,
                        report_type,
                        source_record_hash,
                        payment_advice_id,
                        bill_cycle,
                        currency,
                        approved_commission,
                        payment_bill_period,
                        payment_status,
                        invoice_status,
                        final_amount,
                        payment_period,
                        advice_generated_at,
                        status_updated_at,
                        reconciliation_status,
                        raw_data
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
                    [
                        importId,
                        data.sourceRowNumber,
                        data.reportType,
                        data.sourceRecordHash,
                        data.paymentAdviceId,
                        data.billCycle,
                        data.currency,
                        data.approvedCommission,
                        data.paymentBillPeriod,
                        data.paymentStatus,
                        data.invoiceStatus,
                        data.finalAmount,
                        data.paymentPeriod,
                        data.adviceGeneratedAt,
                        data.statusUpdatedAt,
                        JSON.stringify(data.rawData)
                    ]
                );

                if (insertResult.affectedRows) {
                    importedRows++;
                }
            } catch (error) {
                if (error.code === "ER_DUP_ENTRY") {
                    skippedRows++;
                    continue;
                }

                errors.push({
                    rowNumber: Number(row.__rowNumber || 0),
                    code: error.message
                });
            }
        }

        const failedRows = errors.length;

        const finalStatus = parsed.rows.length === 0
            ? "empty"
            : failedRows > 0
                ? (importedRows > 0 ? "partial" : "failed")
                : "success";

        // Cập nhật kết quả import vào bảng staging chính.
        await conn.execute(
            `UPDATE affiliate_settlement_imports
             SET imported_rows = ?,
                 skipped_rows = ?,
                 failed_rows = ?,
                 status = ?,
                 error_message = ?,
                 completed_at = NOW()
             WHERE id = ?`,
            [
                importedRows,
                skippedRows,
                failedRows,
                finalStatus,
                failedRows ? JSON.stringify(errors.slice(0, 50)) : null,
                importId
            ]
        );

        // Cập nhật nhật ký đồng bộ.
        await conn.execute(
            `UPDATE affiliate_sync_logs
             SET status = ?,
                 success_rows = ?,
                 failed_rows = ?,
                 error_message = ?,
                 completed_at = NOW()
             WHERE id = ?`,
            [
                finalStatus === "empty" ? "success" : finalStatus,
                importedRows,
                failedRows,
                failedRows ? JSON.stringify(errors.slice(0, 50)) : null,
                syncLogId
            ]
        );

        await conn.commit();

        return {
            success: true,
            importId,
            syncLogId,
            reportType,
            fileName: parsed.fileName,
            totalRows: parsed.rows.length,
            importedRows,
            skippedRows,
            failedRows,
            status: finalStatus,
            errors: errors.slice(0, 50)
        };
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}


module.exports = {
    detectReportType,
    previewSettlementReport,
    importSettlementReport
};
