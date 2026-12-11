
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

    // Hỗ trợ 23,502.96 và 23.502,96.
    if (/^-?\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(normalized)) {
        normalized = normalized.replace(/,/g, "");
    } else if (/^-?\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(normalized)) {
        normalized = normalized.replace(/\./g, "").replace(",", ".");
    } else if (/^-?\d+,\d{1,2}$/.test(normalized)) {
        normalized = normalized.replace(",", ".");
    }

    const match = normalized.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);

    if (!match) {
        throw new Error(`AFFILIATE_SETTLEMENT_${field.toUpperCase()}_INVALID`);
    }

    // DECIMAL(20,2) UNSIGNED: tối đa 18 chữ số nguyên và 2 chữ số thập phân.
    if (match[1] === "-" && (BigInt(match[2]) !== 0n || BigInt(match[3] || "0") !== 0n)) {
        throw new Error(`AFFILIATE_SETTLEMENT_${field.toUpperCase()}_INVALID`);
    }

    const whole = BigInt(match[2]);
    const fraction = BigInt((match[3] || "").padEnd(2, "0"));
    const minorUnits = whole * 100n + fraction;

    if (minorUnits > 99999999999999999999n) {
        throw new Error(`AFFILIATE_SETTLEMENT_${field.toUpperCase()}_INVALID`);
    }

    return minorUnitsToDecimal(minorUnits);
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

        // Xác định network trước mọi thao tác cập nhật dữ liệu.
        const network = await resolveNetwork(
            conn,
            options.networkCode || "lazada"
        );

        // Chỉ đánh dấu liên kết cũ thuộc network đang import.
        // Không thay đổi Settlement đã confirmed/rejected.
        // Không xóa Commission ID hoặc dữ liệu kiểm toán.
        const staleConditions = [
            "s.network_id = ?",
            "s.status NOT IN ('confirmed', 'rejected')",
            "si.order_id IS NOT NULL",
            `(
                o.id IS NULL
                OR o.network_id <> s.network_id
                OR o.payment_advice_id IS NULL
                OR TRIM(o.payment_advice_id) = ''
                OR o.payment_advice_id <> s.payment_advice_id
            )`
        ];

        const staleParams = [network.id];
        const staleSettlementId = options.settlementId
            ? positiveSettlementId(options.settlementId)
            : null;

        if (staleSettlementId) {
            staleConditions.push("s.id = ?");
            staleParams.push(staleSettlementId);
        }

        await conn.execute(
            `UPDATE affiliate_settlement_items si
             INNER JOIN affiliate_settlements s
                ON s.id = si.settlement_id
             LEFT JOIN affiliate_orders o
                ON o.id = si.order_id
             SET si.reconciliation_status = 'conflict',
                 si.reconciliation_note = 'ORDER_PAYMENT_ADVICE_LINK_CHANGED_OR_MISSING',
                 si.updated_at = NOW()
             WHERE ${staleConditions.join(" AND ")}`,
            staleParams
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



function decimalToMinorUnits(value) {
    if (value === null || value === undefined || value === "") {
        return null;
    }

    const raw = String(value).trim();
    const match = raw.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);

    if (!match) {
        throw new Error("AFFILIATE_SETTLEMENT_AMOUNT_INVALID");
    }

    const whole = BigInt(match[2]);
    const fraction = BigInt((match[3] || "").padEnd(2, "0"));
    const amount = whole * 100n + fraction;

    // Các cột tiền đang dùng DECIMAL(20,2) UNSIGNED.
    if (
        match[1] === "-" && amount !== 0n ||
        amount > 99999999999999999999n
    ) {
        throw new Error("AFFILIATE_SETTLEMENT_AMOUNT_INVALID");
    }

    return amount;
}

function minorUnitsToDecimal(value) {
    if (value === null || value === undefined) {
        return null;
    }

    const amount = BigInt(value);

    if (amount < 0n || amount > 99999999999999999999n) {
        throw new Error("AFFILIATE_SETTLEMENT_AMOUNT_INVALID");
    }

    const whole = amount / 100n;
    const fraction = String(amount % 100n).padStart(2, "0");

    return `${whole}.${fraction}`;
}


function uniqueField(rows, getter) {
    const values = rows
        .map(getter)
        .map(normalizeText)
        .filter(Boolean);

    const unique = [...new Set(values.map(value => value.trim().toUpperCase()))];

    return {
        value: values.length ? values[0].trim() : null,
        consistent: unique.length <= 1
    };
}

function aggregatePaymentBill(rows, errors) {
    if (!rows.length) return null;

    const currency = uniqueField(rows, row => row.currency);
    
    const periodValues = rows
        .map(row => normalizeText(row.payment_bill_period || row.bill_cycle))
        .filter(Boolean);

    const uniquePeriods = [
        ...new Set(periodValues.map(normalizePeriod))
    ];

    const period = {
        value: periodValues.length ? periodValues[0] : null,
        consistent: uniquePeriods.length <= 1
    };

    const paymentStatus = uniqueField(rows, row => row.payment_status);

    if (!currency.consistent) errors.push("PAYMENT_BILL_CURRENCY_CONFLICT");
    if (!period.consistent) errors.push("PAYMENT_BILL_PERIOD_CONFLICT");
    if (!paymentStatus.consistent) errors.push("PAYMENT_BILL_STATUS_CONFLICT");

    let total = 0n;
    let amountValid = true;

    for (const row of rows) {
        const amount = decimalToMinorUnits(row.approved_commission);

        if (amount === null) {
            amountValid = false;
            continue;
        }

        total += amount;
    }

    if (!amountValid) {
        errors.push("PAYMENT_BILL_AMOUNT_MISSING");
    }

    if (!currency.value) errors.push("PAYMENT_BILL_CURRENCY_MISSING");
    if (!period.value) errors.push("PAYMENT_BILL_PERIOD_MISSING");
    if (!paymentStatus.value) errors.push("PAYMENT_BILL_STATUS_MISSING");

    return {
        currency: currency.value,
        period: period.value,
        paymentStatus: paymentStatus.value,
        amount: amountValid ? minorUnitsToDecimal(total) : null
    };
}

function normalizeCompareValue(value) {
    return normalizeText(value)?.trim().toUpperCase() || null;
}


function normalizePeriod(value) {
    return normalizeText(value)
        ?.toUpperCase()
        .replace(/\s+/g, "") || null;
}



async function reconcileSettlementImports(options = {}) {
    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        const network = await resolveNetwork(
            conn,
            options.networkCode || "lazada"
        );

        const normalizeCurrency = value =>
            String(value || "").trim().toUpperCase();

        // Khóa staging trong lúc xác định phiên bản báo cáo mới nhất.
        const [sourceRows] = await conn.execute(
            `SELECT
                r.id AS import_row_id,
                r.import_id,
                r.report_type,
                r.payment_advice_id,
                r.bill_cycle,
                r.currency,
                r.approved_commission,
                r.payment_bill_period,
                r.payment_status,
                r.invoice_status,
                r.final_amount,
                r.payment_period,
                r.advice_generated_at,
                r.status_updated_at,
                i.source_file_name,
                i.source_file_hash,
                i.created_at AS import_created_at
             FROM affiliate_settlement_import_rows r
             INNER JOIN affiliate_settlement_imports i
                ON i.id = r.import_id
             WHERE i.network_id = ?
               AND i.status IN ('success', 'partial')
               AND r.payment_advice_id IS NOT NULL
               AND TRIM(r.payment_advice_id) <> ''
             ORDER BY i.created_at DESC, i.id DESC, r.id ASC
             FOR UPDATE`,
            [network.id]
        );

        // Chọn lần import mới nhất của từng loại báo cáo / Advice ID.
        const latest = new Map();

        for (const row of sourceRows) {
            const adviceId = normalizeText(row.payment_advice_id);
            const key = `${row.report_type}:${adviceId}`;

            if (!latest.has(key)) {
                latest.set(key, {
                    reportType: row.report_type,
                    adviceId,
                    importId: row.import_id,
                    fileName: row.source_file_name,
                    fileHash: row.source_file_hash,
                    rows: []
                });
            }

            const group = latest.get(key);

            if (String(group.importId) === String(row.import_id)) {
                group.rows.push(row);
            }
        }

        const adviceGroups = new Map();

        for (const group of latest.values()) {
            if (!adviceGroups.has(group.adviceId)) {
                adviceGroups.set(group.adviceId, {});
            }

            adviceGroups.get(group.adviceId)[group.reportType] = group;
        }

        const results = [];

        for (const [adviceId, reports] of adviceGroups.entries()) {
            const bill = reports.payment_bill || null;
            const advice = reports.payment_advice || null;
            const errors = [];

            if (!bill) errors.push("PAYMENT_BILL_MISSING");
            if (!advice) errors.push("PAYMENT_ADVICE_MISSING");

            const billData = bill
                ? aggregatePaymentBill(bill.rows, errors)
                : null;

            let adviceData = null;

            if (advice) {
                if (advice.rows.length !== 1) {
                    errors.push("PAYMENT_ADVICE_DUPLICATE_ROWS");
                }

                const row = advice.rows[0];

                if (row) {
                    adviceData = {
                        paymentStatus: normalizeText(row.payment_status),
                        invoiceStatus: normalizeText(row.invoice_status),
                        amount: row.final_amount === null
                            ? null
                            : String(row.final_amount),
                        period: normalizeText(row.payment_period),
                        currency: normalizeCurrency(row.currency),
                        generatedAt: row.advice_generated_at,
                        statusUpdatedAt: row.status_updated_at
                    };

                    if (!adviceData.paymentStatus) {
                        errors.push("PAYMENT_ADVICE_STATUS_MISSING");
                    }

                    if (!adviceData.invoiceStatus) {
                        errors.push("PAYMENT_ADVICE_INVOICE_STATUS_MISSING");
                    }

                    if (adviceData.amount === null || adviceData.amount === "") {
                        errors.push("PAYMENT_ADVICE_AMOUNT_MISSING");
                    }

                    if (!adviceData.period) {
                        errors.push("PAYMENT_ADVICE_PERIOD_MISSING");
                    }
                }
            }

            const grossAmount = billData?.amount ?? null;
            const netAmount = adviceData?.amount ?? null;

            let grossMinor = null;
            let netMinor = null;

            const billCurrency = normalizeCurrency(
                billData?.currency
            );

            // Bill là nguồn Currency chuẩn.
            if (billData) {
                if (!billCurrency) {
                    errors.push("PAYMENT_BILL_CURRENCY_MISSING");
                } else if (billCurrency !== "VND") {
                    errors.push("PAYMENT_BILL_CURRENCY_INVALID");
                }

                billData.currency = billCurrency || null;
            }

            // Advice của Lazada có thể không cung cấp Currency.
            // Chỉ kế thừa từ Bill nếu Bill xác định được Currency hợp lệ.
            if (adviceData && billCurrency === "VND") {
                if (!adviceData.currency) {
                    adviceData.currency = billCurrency;
                    adviceData.currencyInherited = true;
                } else if (adviceData.currency !== billCurrency) {
                    errors.push("PAYMENT_ADVICE_CURRENCY_MISMATCH");
                }
            }

            if (
                adviceData &&
                adviceData.currency &&
                adviceData.currency !== "VND"
            ) {
                errors.push("PAYMENT_ADVICE_CURRENCY_INVALID");
            }

            if (billData && adviceData) {
                // Kiểm tra sự tồn tại của từng khoản tiền độc lập.
                if (grossAmount === null || grossAmount === "") {
                    errors.push("PAYMENT_BILL_AMOUNT_MISSING");
                }

                if (netAmount === null || netAmount === "") {
                    errors.push("PAYMENT_ADVICE_AMOUNT_MISSING");
                }

                // Payment Bill: kiểm tra Gross độc lập.
                if (grossAmount !== null && grossAmount !== "") {
                    try {
                        grossMinor = decimalToMinorUnits(grossAmount);

                        if (grossMinor === null || grossMinor < 0n) {
                            errors.push("PAYMENT_BILL_AMOUNT_INVALID");
                        }
                    } catch (error) {
                        errors.push("PAYMENT_BILL_AMOUNT_INVALID");
                    }
                }

                // Payment Advice: kiểm tra Net độc lập.
                if (netAmount !== null && netAmount !== "") {
                    try {
                        netMinor = decimalToMinorUnits(netAmount);

                        if (netMinor === null || netMinor < 0n) {
                            errors.push("PAYMENT_ADVICE_AMOUNT_INVALID");
                        }
                    } catch (error) {
                        errors.push("PAYMENT_ADVICE_AMOUNT_INVALID");
                    }
                }

                // Không so sánh Gross với Net.
                // Không yêu cầu trạng thái thanh toán của hai file giống nhau.

                // So sánh kỳ báo cáo.
                if (
                    billData.period &&
                    adviceData.period &&
                    normalizePeriod(billData.period) !==
                    normalizePeriod(adviceData.period)
                ) {
                    errors.push("SETTLEMENT_PERIOD_MISMATCH");
                }
            }

            const reportPairMatched =
                Boolean(bill && advice) &&
                errors.length === 0;

            const rowStatus = !bill || !advice
                ? "unmatched"
                : errors.length > 0
                    ? "conflict"
                    : "matched";

            const note = reportPairMatched
                ? [
                    "Payment Bill và Payment Advice khớp ID, kỳ và Currency.",
                    `Gross: ${grossAmount} VND.`,
                    `Net: ${netAmount} VND.`,
                    "Gross và Net được kiểm tra độc lập.",
                    "Chưa xác nhận thanh toán hoặc đối soát đơn hàng."
                ].join(" ")
                : errors.join(", ");

            // Cập nhật các dòng thuộc lần import mới nhất.
            if (bill) {
                await conn.execute(
                    `UPDATE affiliate_settlement_import_rows
                     SET reconciliation_status = ?,
                         reconciliation_note = ?
                     WHERE import_id = ?
                       AND report_type = 'payment_bill'
                       AND payment_advice_id = ?`,
                    [
                        rowStatus,
                        note,
                        bill.importId,
                        adviceId
                    ]
                );
            }

            if (advice) {
                // Lưu Currency đã chuẩn hóa vào staging.
                // raw_data vẫn giữ nguyên dữ liệu gốc từ file.
                await conn.execute(
                    `UPDATE affiliate_settlement_import_rows
                     SET currency = CASE
                            WHEN (
                                currency IS NULL
                                OR TRIM(currency) = ''
                            ) AND ? = 1
                            THEN ?
                            ELSE currency
                         END,
                         reconciliation_status = ?,
                         reconciliation_note = ?
                     WHERE import_id = ?
                       AND report_type = 'payment_advice'
                       AND payment_advice_id = ?`,
                    [
                        adviceData?.currencyInherited ? 1 : 0,
                        billCurrency || null,
                        rowStatus,
                        note,
                        advice.importId,
                        adviceId
                    ]
                );
            }

            let settlementId = null;
            let settlementStatus = null;
            let preservedTerminalState = false;

            // Chỉ tạo Settlement khi có Bill và Currency hợp lệ.
            if (billData && billCurrency === "VND") {
                const [existing] = await conn.execute(
                    `SELECT id, status
                     FROM affiliate_settlements
                     WHERE network_id = ?
                       AND payment_advice_id = ?
                     LIMIT 1
                     FOR UPDATE`,
                    [network.id, adviceId]
                );

                const existingSettlement = existing[0] || null;

                if (
                    existingSettlement &&
                    ["confirmed", "rejected"].includes(
                        existingSettlement.status
                    )
                ) {
                    settlementId = existingSettlement.id;
                    settlementStatus = existingSettlement.status;
                    preservedTerminalState = true;
                } else {
                    const billPeriod = billData.period || null;
                    const advicePeriod = adviceData?.period || null;

                    // Gross và Net luôn được lưu riêng.
                    const reportedAmount = grossAmount;
                    const finalAmount = netAmount;

                    const sourceFileNames = [
                        bill?.fileName,
                        advice?.fileName
                    ].filter(Boolean);

                    const sourceFileHash = sha256(JSON.stringify({
                        networkId: network.id,
                        adviceId,
                        billImportId: bill?.importId || null,
                        billFileHash: bill?.fileHash || null,
                        adviceImportId: advice?.importId || null,
                        adviceFileHash: advice?.fileHash || null
                    }));

                    const rawData = JSON.stringify({
                        reconciliationType: "report_level",
                        paymentAdviceId: adviceId,

                        paymentBillImportId: bill?.importId || null,
                        paymentAdviceImportId: advice?.importId || null,

                        paymentBillRows: bill?.rows.length || 0,
                        paymentAdviceRows: advice?.rows.length || 0,

                        currency: billCurrency,

                        // Gross: trước thuế.
                        billAmount: grossAmount,
                        grossAmount,

                        // Net: sau thuế.
                        adviceFinalAmount: netAmount,
                        netAmount,

                        // Không so sánh Gross với Net.
                        amountComparisonRule: "independent_validation",

                        reportPairMatched,
                        errors
                    });

                    const nextStatus = reportPairMatched
                        ? "imported"
                        : "reconciling";

                    const totalRows =
                        (bill?.rows.length || 0) +
                        (advice?.rows.length || 0);

                    const [saveResult] = await conn.execute(
                        `INSERT INTO affiliate_settlements (
                            network_id,
                            payment_advice_id,
                            payment_bill_period,
                            payment_period,
                            advice_generated_at,
                            status_updated_at,
                            source_payment_status,
                            invoice_status,
                            currency,
                            reported_amount,
                            final_amount,
                            matched_amount,
                            status,
                            source_file_name,
                            source_file_hash,
                            raw_data,
                            total_rows,
                            matched_rows,
                            unmatched_rows,
                            created_by
                        ) VALUES (
                            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?
                        )
                        ON DUPLICATE KEY UPDATE
                            payment_bill_period = VALUES(payment_bill_period),
                            payment_period = VALUES(payment_period),
                            advice_generated_at = VALUES(advice_generated_at),
                            status_updated_at = VALUES(status_updated_at),
                            source_payment_status = VALUES(source_payment_status),
                            invoice_status = VALUES(invoice_status),
                            currency = VALUES(currency),
                            reported_amount = VALUES(reported_amount),
                            final_amount = VALUES(final_amount),
                            status = VALUES(status),
                            source_file_name = VALUES(source_file_name),
                            source_file_hash = VALUES(source_file_hash),
                            raw_data = VALUES(raw_data),
                            total_rows = VALUES(total_rows),
                            matched_rows = VALUES(matched_rows),
                            unmatched_rows = VALUES(unmatched_rows)`,
                        [
                            network.id,
                            adviceId,
                            billPeriod,
                            advicePeriod,
                            adviceData?.generatedAt || null,
                            adviceData?.statusUpdatedAt || null,
                            adviceData?.paymentStatus || null,
                            adviceData?.invoiceStatus || null,
                            billCurrency,
                            reportedAmount,
                            finalAmount,
                            nextStatus,
                            sourceFileNames.join(" | ") || null,
                            sourceFileHash,
                            rawData,
                            totalRows,
                            reportPairMatched ? totalRows : 0,
                            reportPairMatched ? 0 : totalRows,
                            options.createdBy || null
                        ]
                    );

                    settlementId =
                        saveResult.insertId ||
                        existingSettlement?.id ||
                        null;

                    settlementStatus = nextStatus;
                }
            }

            results.push({
                paymentAdviceId: adviceId,

                paymentBillImportId: bill?.importId || null,
                paymentAdviceImportId: advice?.importId || null,

                currency: billCurrency || null,

                grossAmount,
                netAmount,

                billAmount: grossAmount,
                adviceFinalAmount: netAmount,

                paymentStatus: adviceData?.paymentStatus || null,

                reportPairMatched,
                reconciliationStatus: rowStatus,

                settlementId,
                settlementStatus,
                preservedTerminalState,

                errors
            });
        }

        await conn.commit();

        return {
            success: true,
            networkCode: network.code,
            processedAdviceCount: results.length,
            matchedCount: results.filter(
                item => item.reportPairMatched
            ).length,
            issueCount: results.filter(
                item => !item.reportPairMatched
            ).length,
            results
        };
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}


function normalizeSettlementStatus(value) {
    return normalizeText(value)?.trim().toLowerCase() || null;
}



function buildOrderSettlementState(order, settlement) {
    const errors = [];
    const warnings = [];

    // Payment status phải lấy từ Payment Advice.
    const paymentStatus = normalizeSettlementStatus(
        settlement.source_payment_status
    );

    const validity = normalizeSettlementStatus(
        order.validity
    );

    const orderCurrency = normalizeCompareValue(order.currency);
    const settlementCurrency = normalizeCompareValue(settlement.currency);

    const orderAdviceId = normalizeCompareValue(
        order.payment_advice_id
    );

    const settlementAdviceId = normalizeCompareValue(
        settlement.payment_advice_id
    );

    // 1. Payment Advice linkage
    if (!orderAdviceId || orderAdviceId !== settlementAdviceId) {
        errors.push("PAYMENT_ADVICE_ID_MISMATCH");
    }

    // 2. Currency
    if (
        orderCurrency !== "VND" ||
        settlementCurrency !== "VND"
    ) {
        errors.push("CURRENCY_INVALID");
    }

    // 3. Validate Payment Advice Net
    let adviceNetAmount = null;

    try {
        const netMinor = decimalToMinorUnits(
            settlement.final_amount
        );

        if (netMinor === null || netMinor <= 0n) {
            errors.push("ADVICE_FINAL_AMOUNT_INVALID");
        } else {
            adviceNetAmount = minorUnitsToDecimal(netMinor);
        }
    } catch {
        errors.push("ADVICE_FINAL_AMOUNT_INVALID");
    }

    // 4. Validate Order Gross reference.
    // Đây KHÔNG phải số tiền được cấp Credits.
    let grossReferenceAmount = null;

    try {
        const grossMinor = decimalToMinorUnits(order.payout);

        if (grossMinor === null || grossMinor <= 0n) {
            errors.push("PAYOUT_INVALID");
        } else {
            grossReferenceAmount = minorUnitsToDecimal(grossMinor);
        }
    } catch {
        errors.push("PAYOUT_INVALID");
    }

    // 5. Click Code and actual User Attribution
    const clickCode = normalizeText(order.sub_id_1);

    const clickId =
        order.resolved_click_id ||
        order.click_id ||
        null;

    const clickUserId = order.click_user_id
        ? String(order.click_user_id)
        : null;

    const clickMatchStatus = normalizeSettlementStatus(
        order.click_match_status
    );

    const clickNetworkId = order.click_network_id;
    const orderNetworkId = order.order_network_id || order.network_id;

    if (!clickCode) {
        errors.push("CLICK_CODE_MISSING");
    }

    if (clickMatchStatus === "ambiguous") {
        errors.push("CLICK_AMBIGUOUS");
    } else if (
        clickMatchStatus === "click_id_conflict" ||
        clickMatchStatus === "network_mismatch"
    ) {
        errors.push("CLICK_ATTRIBUTION_CONFLICT");
    } else if (
        clickMatchStatus === "user_missing" ||
        clickMatchStatus === "not_found" ||
        clickMatchStatus === "missing_code"
    ) {
        errors.push("USER_ATTRIBUTION_INVALID");
    }

    if (!clickId || !clickUserId) {
        errors.push("USER_ATTRIBUTION_INVALID");
    }

    if (
        clickNetworkId !== null &&
        clickNetworkId !== undefined &&
        orderNetworkId !== null &&
        orderNetworkId !== undefined &&
        String(clickNetworkId) !== String(orderNetworkId)
    ) {
        errors.push("CLICK_NETWORK_MISMATCH");
    }

    const normalizedClickCode = normalizeCompareValue(clickCode);

    const normalizedTrackingSubId = normalizeCompareValue(
        order.click_tracking_sub_id
    );

    const normalizedStoredClickCode = normalizeCompareValue(
        order.click_code
    );

    if (
        clickCode &&
        (
            (
                normalizedTrackingSubId &&
                normalizedTrackingSubId !== normalizedClickCode
            ) ||
            (
                normalizedStoredClickCode &&
                normalizedStoredClickCode !== normalizedClickCode
            )
        ) &&
        normalizedTrackingSubId !== normalizedClickCode &&
        normalizedStoredClickCode !== normalizedClickCode
    ) {
        errors.push("CLICK_CODE_MISMATCH");
    }

    // Phải có bằng chứng mã Click khớp thực tế.
    if (
        clickMatchStatus !== "matched" &&
        !(
            normalizedClickCode &&
            (
                normalizedClickCode === normalizedTrackingSubId ||
                normalizedClickCode === normalizedStoredClickCode
            ) &&
            clickId &&
            clickUserId
        )
    ) {
        errors.push("USER_ATTRIBUTION_INVALID");
    }

    // sub_id_3 chỉ là dữ liệu báo cáo, không phải bằng chứng User.
    if (order.attribution_status === "unmatched") {
        errors.push("USER_ATTRIBUTION_INVALID");
    }

    // 6. Order validity
    const terminalStatuses = [
        "cancelled",
        "canceled",
        "returned",
        "refunded",
        "rejected",
        "invalid"
    ];

    const orderStatus = normalizeSettlementStatus(
        order.order_status
    );

    if (
        order.returned_time ||
        terminalStatuses.includes(orderStatus) ||
        terminalStatuses.includes(validity)
    ) {
        errors.push("ORDER_NOT_VALID");
    } else if (validity !== "valid") {
        errors.push("ORDER_NOT_VALID");
    }

    // 7. Payment Advice status
    // Chưa paid thì không được xác nhận hoặc cấp Credits.
    if (paymentStatus !== "paid") {
        warnings.push(
            paymentStatus
                ? "PAYMENT_ADVICE_NOT_PAID"
                : "PAYMENT_ADVICE_STATUS_MISSING"
        );
    }

    // 8. Return reconciliation result
    const uniqueErrors = [...new Set(errors)];
    const uniqueWarnings = [...new Set(warnings)];

    const result = {
        grossReferenceAmount,
        adviceNetAmount,
        paymentStatus,
        clickId,
        attributedUserId: clickUserId,
        clickCode,
        errors: uniqueErrors,
        warnings: uniqueWarnings
    };

    if (uniqueErrors.length) {
        return {
            ...result,
            status: "conflict",
            note: uniqueErrors.join(", ")
        };
    }

    if (uniqueWarnings.length) {
        return {
            ...result,
            status: "pending",
            note: uniqueWarnings.join(", ")
        };
    }

    return {
        ...result,
        status: "matched",
        note: "ORDER_ATTRIBUTION_AND_PAYMENT_ADVICE_VALID. ACTUAL_RECEIPT_REQUIRES_MANUAL_CONFIRMATION."
    };
}


async function reconcileSettlementOrders(options = {}) {
    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        const settlementId = options.settlementId
            ? positiveSettlementId(options.settlementId)
            : null;

        const networkCode = normalizeText(options.networkCode);

        // =====================================================
        // 1. ĐÁNH DẤU ITEM CŨ KHÔNG CÒN KHỚP ORDER
        // =====================================================

        const staleConditions = [
            "s.status NOT IN ('confirmed', 'rejected')",
            "si.order_id IS NOT NULL",
            `(
                o.id IS NULL
                OR o.network_id <> s.network_id
                OR o.payment_advice_id IS NULL
                OR TRIM(o.payment_advice_id) = ''
                OR o.payment_advice_id <> s.payment_advice_id
            )`
        ];

        const staleParams = [];

        if (settlementId) {
            staleConditions.push("s.id = ?");
            staleParams.push(settlementId);
        }

        if (networkCode) {
            staleConditions.push("n.code = ?");
            staleParams.push(networkCode.toLowerCase());
        }

        const [staleResult] = await conn.execute(
            `UPDATE affiliate_settlement_items si
             INNER JOIN affiliate_settlements s
                ON s.id = si.settlement_id
             INNER JOIN affiliate_networks n
                ON n.id = s.network_id
             LEFT JOIN affiliate_orders o
                ON o.id = si.order_id
             SET si.reconciliation_status = 'conflict',
                 si.reconciliation_note =
                    'ORDER_PAYMENT_ADVICE_LINK_CHANGED_OR_MISSING',
                 si.updated_at = NOW()
             WHERE ${staleConditions.join(" AND ")}
               AND si.commission_id IS NULL
               AND NOT EXISTS (
                    SELECT 1
                    FROM affiliate_order_payment_confirmations pc
                    WHERE pc.order_id = si.order_id
                      AND pc.status = 'confirmed'
               )
               AND NOT EXISTS (
                    SELECT 1
                    FROM affiliate_commissions c
                    WHERE c.order_id = si.order_id
                      AND c.status = 'confirmed'
                      AND c.reward_transaction_id IS NOT NULL
               )`,
            staleParams
        );

        const staleCount = Number(staleResult.affectedRows || 0);

        // =====================================================
        // 2. LẤY SETTLEMENT VÀ TOÀN BỘ ORDER LIÊN QUAN
        // =====================================================

        const conditions = [
            "s.status NOT IN ('confirmed', 'rejected')",
            "o.payment_advice_id IS NOT NULL",
            "TRIM(o.payment_advice_id) <> ''",
            "o.payment_advice_id = s.payment_advice_id",
            "o.network_id = s.network_id"
        ];

        const params = [];

        if (settlementId) {
            conditions.push("s.id = ?");
            params.push(settlementId);
        }

        if (networkCode) {
            conditions.push("n.code = ?");
            params.push(networkCode.toLowerCase());
        }

        const [rows] = await conn.execute(
            `SELECT
                s.id AS settlement_id,
                s.network_id AS settlement_network_id,
                s.payment_advice_id AS settlement_payment_advice_id,
                s.currency AS settlement_currency,
                s.reported_amount AS settlement_reported_amount,
                s.final_amount AS settlement_final_amount,
                s.source_payment_status AS settlement_payment_status,
                s.invoice_status AS settlement_invoice_status,
                s.status AS settlement_status,

                o.id AS order_id,
                o.network_id AS order_network_id,
                o.external_checkout_id,
                o.external_sub_order_id,
                o.sku_order_id,
                o.product_external_id,
                o.product_name,

                o.payment_advice_id,
                o.payment_status,
                o.payment_bill_period,
                o.currency,
                o.payout,
                o.validity,
                o.order_status,
                o.returned_time,

                o.sub_id_1,
                o.sub_id_3,
                o.click_id,
                o.attribution_status,

                ac.id AS resolved_click_id,
                ac.click_code,
                ac.tracking_sub_id AS click_tracking_sub_id,
                ac.user_id AS click_user_id,
                ac.network_id AS click_network_id,

                o.updated_at AS order_updated_at

             FROM affiliate_settlements s

             INNER JOIN affiliate_networks n
                ON n.id = s.network_id

             INNER JOIN affiliate_orders o
                ON o.network_id = s.network_id
               AND o.payment_advice_id = s.payment_advice_id

             LEFT JOIN affiliate_clicks ac
                ON ac.id = o.click_id
               AND ac.network_id = o.network_id

             WHERE ${conditions.join(" AND ")}

             ORDER BY s.id ASC, o.id ASC

             FOR UPDATE`,
            params
        );

        // =====================================================
        // 3. NHÓM ORDER THEO SETTLEMENT
        //    VÀ PHÂN BỔ ADVICE NET THEO GROSS
        // =====================================================

        const settlementGroups = new Map();

        for (const row of rows) {
            const key = String(row.settlement_id);

            if (!settlementGroups.has(key)) {
                settlementGroups.set(key, []);
            }

            settlementGroups.get(key).push(row);
        }

        const allocations = new Map();
        const allocationErrors = new Map();

        for (const [groupKey, groupRows] of settlementGroups) {
            const first = groupRows[0];
            const groupErrors = [];

            let totalGrossMinor = 0n;
            let reportedGrossMinor = null;
            let adviceNetMinor = null;

            // Currency
            if (
                normalizeCompareValue(first.settlement_currency) !== "VND"
            ) {
                groupErrors.push("SETTLEMENT_CURRENCY_INVALID");
            }

            for (const row of groupRows) {
                if (normalizeCompareValue(row.currency) !== "VND") {
                    groupErrors.push("ORDER_CURRENCY_INVALID");
                }

                try {
                    const grossMinor = decimalToMinorUnits(row.payout);

                    if (grossMinor === null || grossMinor <= 0n) {
                        groupErrors.push("ORDER_GROSS_INVALID");
                    } else {
                        row._grossMinor = grossMinor;
                        totalGrossMinor += grossMinor;
                    }
                } catch {
                    groupErrors.push("ORDER_GROSS_INVALID");
                }
            }

            // Bill Gross
            try {
                reportedGrossMinor = decimalToMinorUnits(
                    first.settlement_reported_amount
                );

                if (
                    reportedGrossMinor === null ||
                    reportedGrossMinor <= 0n
                ) {
                    groupErrors.push("PAYMENT_BILL_GROSS_INVALID");
                }
            } catch {
                groupErrors.push("PAYMENT_BILL_GROSS_INVALID");
            }

            // Advice Net
            try {
                adviceNetMinor = decimalToMinorUnits(
                    first.settlement_final_amount
                );

                if (
                    adviceNetMinor === null ||
                    adviceNetMinor <= 0n
                ) {
                    groupErrors.push("PAYMENT_ADVICE_NET_INVALID");
                }
            } catch {
                groupErrors.push("PAYMENT_ADVICE_NET_INVALID");
            }

            // Tổng Order Gross phải khớp chính xác Bill Gross.
            if (
                reportedGrossMinor !== null &&
                totalGrossMinor !== reportedGrossMinor
            ) {
                groupErrors.push("ORDER_GROSS_TOTAL_MISMATCH");
            }

            const uniqueGroupErrors = [
                ...new Set(groupErrors)
            ];

            if (uniqueGroupErrors.length) {
                allocationErrors.set(groupKey, uniqueGroupErrors);
                continue;
            }

            // -------------------------------------------------
            // Phân bổ theo tỷ trọng Gross.
            // Làm tròn xuống trước, sau đó phân phối số dư
            // theo phần dư lớn nhất.
            // -------------------------------------------------

            const allocationParts = [];

            let allocatedTotal = 0n;

            for (const row of groupRows) {
                const numerator = adviceNetMinor * row._grossMinor;

                const baseAmount = numerator / totalGrossMinor;
                const remainder = numerator % totalGrossMinor;

                allocationParts.push({
                    row,
                    amount: baseAmount,
                    remainder
                });

                allocatedTotal += baseAmount;
            }

            let remainingMinor = adviceNetMinor - allocatedTotal;

            allocationParts.sort((a, b) => {
                if (a.remainder > b.remainder) return -1;
                if (a.remainder < b.remainder) return 1;

                return Number(a.row.order_id) -
                    Number(b.row.order_id);
            });

            for (let i = 0; remainingMinor > 0n; i++) {
                allocationParts[i].amount += 1n;
                remainingMinor -= 1n;
            }

            for (const part of allocationParts) {
                allocations.set(
                    `${groupKey}:${part.row.order_id}`,
                    minorUnitsToDecimal(part.amount)
                );
            }
        }

        // =====================================================
        // 4. KIỂM TRA ITEM ĐÃ CÓ VÀ BẢO VỆ PHÂN BỔ ĐÃ CHỐT
        // =====================================================

        const existingItemsMap = new Map();
        const protectedAllocationConflicts = new Set();

        let protectedCount = 0;
        let changedAfterConfirmationCount = 0;

        for (const row of rows) {
            const itemKey =
                `${row.settlement_id}:${row.order_id}`;

            const [existingItems] = await conn.execute(
                `SELECT
                    si.id,
                    si.amount,
                    si.commission_id,
                    si.raw_data,
                    si.reconciliation_status,

                    EXISTS (
                        SELECT 1
                        FROM affiliate_order_payment_confirmations pc
                        WHERE pc.order_id = si.order_id
                          AND pc.status = 'confirmed'
                    ) AS has_payment_confirmation,

                    EXISTS (
                        SELECT 1
                        FROM affiliate_commissions c
                        WHERE c.order_id = si.order_id
                          AND c.status = 'confirmed'
                          AND c.reward_transaction_id IS NOT NULL
                    ) AS has_reward_transaction

                 FROM affiliate_settlement_items si

                 WHERE si.settlement_id = ?
                   AND si.order_id = ?

                 LIMIT 1
                 FOR UPDATE`,
                [
                    row.settlement_id,
                    row.order_id
                ]
            );

            if (!existingItems.length) {
                continue;
            }

            const existing = existingItems[0];

            const hasConfirmation =
                Number(existing.has_payment_confirmation) === 1;

            const hasCommission =
                existing.commission_id !== null;

            const hasReward =
                Number(existing.has_reward_transaction) === 1;

            const isProtected =
                hasConfirmation ||
                hasCommission ||
                hasReward;

            existingItemsMap.set(itemKey, {
                ...existing,
                isProtected
            });

            if (!isProtected) {
                continue;
            }

            protectedCount++;

            const expectedAllocation = allocations.get(itemKey);

            if (
                expectedAllocation !== undefined &&
                decimalToMinorUnits(existing.amount) !==
                    decimalToMinorUnits(expectedAllocation)
            ) {
                protectedAllocationConflicts.add(
                    String(row.settlement_id)
                );
            }
        }

        // =====================================================
        // 5. XÁC MINH CLICK CODE VÀ USER ATTRIBUTION
        // =====================================================

        let createdCount = 0;
        let updatedCount = 0;

        let matchedCount = 0;
        let pendingCount = 0;
        let conflictCount = 0;

        let clickMatchedCount = 0;
        let clickMissingCount = 0;
        let clickAmbiguousCount = 0;
        let clickConflictCount = 0;

        for (const row of rows) {
            const clickCode = String(row.sub_id_1 || "").trim();

            row.resolved_click_id = null;
            row.click_code = null;
            row.click_tracking_sub_id = null;
            row.click_user_id = null;
            row.click_network_id = null;
            row.click_match_status = "missing_code";

            if (!clickCode) {
                clickMissingCount++;
            } else {
                const [clickRows] = await conn.execute(
                    `SELECT
                        id,
                        click_code,
                        tracking_sub_id,
                        user_id,
                        network_id,
                        attribution_status
                     FROM affiliate_clicks
                     WHERE network_id = ?
                       AND (
                            BINARY tracking_sub_id = BINARY ?
                            OR BINARY click_code = BINARY ?
                       )
                     ORDER BY id ASC
                     LIMIT 2
                     FOR UPDATE`,
                    [
                        row.order_network_id,
                        clickCode,
                        clickCode
                    ]
                );

                if (clickRows.length === 0) {
                    row.click_match_status = "not_found";
                    clickMissingCount++;
                } else if (clickRows.length > 1) {
                    row.click_match_status = "ambiguous";
                    clickAmbiguousCount++;
                } else {
                    const click = clickRows[0];

                    if (
                        row.click_id !== null &&
                        Number(row.click_id) !== Number(click.id)
                    ) {
                        row.click_match_status = "click_id_conflict";
                        clickConflictCount++;
                    } 
                    else if (click.attribution_status === "unmatched") {
                        row.click_match_status = "click_unmatched";
                        clickConflictCount++;
                    }else if (!click.user_id) {
                        row.click_match_status = "user_missing";
                        clickMissingCount++;
                    } else if (
                        Number(click.network_id) !==
                        Number(row.order_network_id)
                    ) {
                        row.click_match_status = "network_mismatch";
                        clickConflictCount++;
                    } else {
                        row.resolved_click_id = click.id;
                        row.click_code = click.click_code;
                        row.click_tracking_sub_id = click.tracking_sub_id;
                        row.click_user_id = click.user_id;
                        row.click_network_id = click.network_id;
                        row.click_match_status = "matched";

                        if (row.click_id === null) {
                            const [linkResult] = await conn.execute(
                                `UPDATE affiliate_orders
                                 SET click_id = ?,
                                     attribution_status = 'matched',
                                     updated_at = CURRENT_TIMESTAMP
                                 WHERE id = ?
                                   AND network_id = ?
                                   AND click_id IS NULL`,
                                [
                                    click.id,
                                    row.order_id,
                                    row.order_network_id
                                ]
                            );

                            if (
                                Number(linkResult.affectedRows || 0) === 1
                            ) {
                                row.click_id = click.id;
                                row.attribution_status = "matched";
                            } else {
                                row.click_match_status = "click_id_conflict";
                                row.resolved_click_id = null;
                                row.click_user_id = null;
                                clickConflictCount++;
                            }
                        }

                        if (row.click_match_status === "matched") {
                            const [clickUpdate] = await conn.execute(
                                `UPDATE affiliate_clicks
                                SET attribution_status = CASE
                                    WHEN attribution_status = 'verified' THEN 'verified'
                                    ELSE 'matched'
                                END
                                WHERE id = ?
                                AND network_id = ?
                                AND user_id = ?
                                AND attribution_status IN ('pending', 'matched', 'verified')`,
                                [
                                    click.id,
                                    row.order_network_id,
                                    click.user_id
                                ]
                            );

                            if (Number(clickUpdate.affectedRows || 0) === 0) {
                                row.click_match_status = "click_status_conflict";
                                row.resolved_click_id = null;
                                row.click_user_id = null;
                                row.click_network_id = null;
                                clickConflictCount++;
                            } else {
                                clickMatchedCount++;
                            }
                        }
                    }
                }
            }

            // =================================================
            // 6. ĐÁNH GIÁ ORDER VỚI PAYMENT ADVICE
            // =================================================

            const settlement = {
                payment_advice_id: row.settlement_payment_advice_id,
                currency: row.settlement_currency,
                reported_amount: row.settlement_reported_amount,
                final_amount: row.settlement_final_amount,
                source_payment_status: row.settlement_payment_status,
                invoice_status: row.settlement_invoice_status
            };

            const order = {
                ...row,
                payment_advice_id: row.payment_advice_id
            };

            const state = buildOrderSettlementState(
                order,
                settlement
            );

            const groupKey = String(row.settlement_id);
            const itemKey = `${groupKey}:${row.order_id}`;

            const groupErrors =
                allocationErrors.get(groupKey) || [];

            const protectedAllocationConflict =
                protectedAllocationConflicts.has(groupKey);

            const allocatedNetAmount =
                allocations.get(itemKey) || "0.00";

            if (groupErrors.length) {
                state.status = "conflict";
                state.errors = [
                    ...new Set([
                        ...(state.errors || []),
                        ...groupErrors
                    ])
                ];
                state.note = state.errors.join(", ");
            }

            if (protectedAllocationConflict) {
                state.status = "conflict";
                state.errors = [
                    ...new Set([
                        ...(state.errors || []),
                        "PROTECTED_ITEM_ALLOCATION_CHANGED"
                    ])
                ];
                state.note = state.errors.join(", ");
            }

            if (
                !groupErrors.length &&
                !protectedAllocationConflict
            ) {
                state.allocatedNetAmount = allocatedNetAmount;
            } else {
                state.allocatedNetAmount = "0.00";
            }

            // =================================================
            // 7. TẠO SOURCE DATA
            // =================================================

            const sourceData = {
                settlementId: row.settlement_id,
                orderId: row.order_id,
                networkId: row.order_network_id,

                checkoutId: row.external_checkout_id,
                subOrderId: row.external_sub_order_id,
                skuOrderId: row.sku_order_id,

                paymentAdviceId: row.payment_advice_id,

                // Trạng thái Payment Advice là nguồn chính.
                paymentAdviceStatus: row.settlement_payment_status,

                // Chỉ lưu để tham khảo, không thay thế Advice status.
                orderPaymentStatus: row.payment_status,

                paymentBillPeriod: row.payment_bill_period,

                currency: row.currency,
                grossReferenceAmount: state.grossReferenceAmount,
                billGrossAmount: row.settlement_reported_amount,
                adviceNetAmount: row.settlement_final_amount,
                allocatedNetAmount: state.allocatedNetAmount,

                grossNetAdjustment:
                    row.settlement_reported_amount !== null &&
                    row.settlement_final_amount !== null
                        ? minorUnitsToDecimal(
                            decimalToMinorUnits(
                                row.settlement_reported_amount
                            ) -
                            decimalToMinorUnits(
                                row.settlement_final_amount
                            )
                        )
                        : null,

                allocationMethod: "proportional_gross",

                validity: row.validity,
                orderStatus: row.order_status,
                returnedTime: row.returned_time,

                clickCode: clickCode || null,
                clickMatchStatus: row.click_match_status,

                clickId: row.resolved_click_id || null,
                clickTrackingSubId: row.click_tracking_sub_id || null,

                clickCodeMatched: Boolean(
                    row.click_match_status === "matched" &&
                    clickCode &&
                    (
                        normalizeCompareValue(clickCode) ===
                            normalizeCompareValue(row.click_tracking_sub_id) ||
                        normalizeCompareValue(clickCode) ===
                            normalizeCompareValue(row.click_code)
                    )
                ),

                attributedUserId: row.click_user_id || null,

                // Không sử dụng sub_id_3 làm bằng chứng Attribution.
                reportedUserId: row.sub_id_3 || null,

                attributionStatus: row.attribution_status,
                orderUpdatedAt: row.order_updated_at
            };

            const sourceRecordHash = sha256(
                JSON.stringify(sourceData)
            );

            const rawData = JSON.stringify({
                source: "affiliate_orders",
                sourceData,
                reconciliation: state,
                actualPaymentConfirmed: false,
                affiliateCreditsIssued: false
            });

            // =================================================
            // 8. KIỂM TRA ITEM ĐÃ TỒN TẠI
            // =================================================

            const existing = existingItemsMap.get(itemKey);

            if (existing) {
                if (existing.isProtected) {
                    // Không ghi đè Item đã xác nhận,
                    // có Commission hoặc đã tạo Reward.

                    if (String(existing.raw_data || "")) {
                        try {
                            const previous = JSON.parse(
                                existing.raw_data
                            );

                            const previousSourceHash = sha256(
                                JSON.stringify(
                                    previous.sourceData || {}
                                )
                            );

                            if (
                                previousSourceHash !== sourceRecordHash
                            ) {
                                changedAfterConfirmationCount++;
                            }
                        } catch {
                            changedAfterConfirmationCount++;
                        }
                    }

                    continue;
                }

                await conn.execute(
                    `UPDATE affiliate_settlement_items
                     SET external_checkout_id = ?,
                         external_sub_order_id = ?,
                         sku_order_id = ?,
                         product_external_id = ?,
                         amount = ?,
                         currency = ?,
                         reconciliation_status = ?,
                         reconciliation_note = ?,
                         source_record_hash = ?,
                         raw_data = ?,
                         updated_at = NOW()
                     WHERE id = ?
                       AND commission_id IS NULL`,
                    [
                        row.external_checkout_id,
                        row.external_sub_order_id,
                        row.sku_order_id,
                        row.product_external_id,
                        state.allocatedNetAmount,
                        row.currency || row.settlement_currency,
                        state.status,
                        state.note,
                        sourceRecordHash,
                        rawData,
                        existing.id
                    ]
                );

                updatedCount++;
            } else {
                // =================================================
                // 9. TẠO ITEM MỚI
                // =================================================

                await conn.execute(
                    `INSERT INTO affiliate_settlement_items (
                        settlement_id,
                        order_id,
                        commission_id,
                        external_checkout_id,
                        external_sub_order_id,
                        sku_order_id,
                        product_external_id,
                        amount,
                        currency,
                        reconciliation_status,
                        reconciliation_note,
                        source_record_hash,
                        raw_data
                    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        row.settlement_id,
                        row.order_id,
                        row.external_checkout_id,
                        row.external_sub_order_id,
                        row.sku_order_id,
                        row.product_external_id,
                        state.allocatedNetAmount,
                        row.currency || row.settlement_currency,
                        state.status,
                        state.note,
                        sourceRecordHash,
                        rawData
                    ]
                );

                createdCount++;
            }

            // =================================================
            // 10. THỐNG KÊ KẾT QUẢ
            // =================================================

            if (state.status === "matched") {
                matchedCount++;
            } else if (state.status === "pending") {
                pendingCount++;
            } else {
                conflictCount++;
            }
        }

        // =====================================================
        // 11. COMMIT
        // =====================================================

        await conn.commit();

        return {
            success: true,

            processedCount: rows.length,
            createdCount,
            updatedCount,
            protectedCount,
            staleCount,

            matchedCount,
            pendingCount,
            conflictCount,

            changedAfterConfirmationCount,

            allocation: {
                settlementCount: settlementGroups.size,
                allocatedOrderCount: allocations.size,
                conflictSettlementCount: allocationErrors.size,
                protectedAllocationConflictCount:
                    protectedAllocationConflicts.size
            },

            attribution: {
                matchedCount: clickMatchedCount,
                missingCount: clickMissingCount,
                ambiguousCount: clickAmbiguousCount,
                conflictCount: clickConflictCount
            },

            actualPaymentConfirmed: false,
            affiliateCreditsIssued: false
        };
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}


function positiveSettlementId(value) {
    const id = String(value ?? "").trim();

    if (!/^[1-9]\d*$/.test(id)) {
        throw new Error("INVALID_AFFILIATE_SETTLEMENT_ID");
    }

    return id;
}


async function getSettlementOrderItems(settlementId, options = {}) {
    const id = positiveSettlementId(settlementId);

    const [settlementRows] = await db.execute(
        `SELECT
            id,
            payment_advice_id,
            currency,
            reported_amount,
            final_amount,
            matched_amount,
            source_payment_status,
            invoice_status,
            status
         FROM affiliate_settlements
         WHERE id = ?
         LIMIT 1`,
        [id]
    );

    if (!settlementRows.length) {
        throw new Error("AFFILIATE_SETTLEMENT_NOT_FOUND");
    }

    const settlement = settlementRows[0];

    const page = Math.max(
        1,
        Number.parseInt(options.page, 10) || 1
    );

    const limit = Math.min(
        100,
        Math.max(1, Number.parseInt(options.limit, 10) || 20)
    );

    const offset = (page - 1) * limit;

    const status = normalizeSettlementStatus(options.status);

    const allowedStatuses = [
        "pending",
        "matched",
        "unmatched",
        "conflict"
    ];

    if (status && !allowedStatuses.includes(status)) {
        throw new Error(
            "INVALID_AFFILIATE_SETTLEMENT_ITEM_STATUS"
        );
    }

    const conditions = [
        "si.settlement_id = ?"
    ];

    const params = [id];

    if (status) {
        conditions.push(
            "si.reconciliation_status = ?"
        );

        params.push(status);
    }

    const where = `WHERE ${conditions.join(" AND ")}`;

    const [rows] = await db.execute(
        `SELECT
            si.id,
            si.settlement_id,
            si.order_id,
            si.commission_id,

            si.external_checkout_id,
            si.external_sub_order_id,
            si.sku_order_id,
            si.product_external_id,

            -- Net thực tế được phân bổ từ Payment Advice.
            si.amount AS allocated_net_amount,

            -- Giữ trường amount cũ để tương thích API.
            si.amount,

            si.currency,
            si.reconciliation_status,
            si.reconciliation_note,
            si.source_record_hash,
            si.raw_data,

            si.created_at,
            si.updated_at,

            o.product_name,
            o.order_status,
            o.payment_status AS order_payment_status,
            o.payment_advice_id,
            o.payment_bill_period,

            -- Gross tham chiếu từ Order.
            o.payout AS gross_reference_amount,

            -- Giữ tên cũ để tương thích frontend.
            o.payout AS expected_commission,

            o.validity,
            o.attribution_status,
            o.click_id,

            ac.user_id AS attributed_user_id,

            -- Dữ liệu Payment Advice chính thức.
            s.source_payment_status AS payment_advice_status,
            s.invoice_status AS payment_advice_invoice_status,
            s.final_amount AS advice_final_amount,
            s.reported_amount AS bill_gross_amount,
            s.matched_amount,
            s.status AS settlement_status,

            s.currency AS settlement_currency,
            s.payment_advice_id AS settlement_payment_advice_id

         FROM affiliate_settlement_items si

         LEFT JOIN affiliate_orders o
            ON o.id = si.order_id

         LEFT JOIN affiliate_clicks ac
            ON ac.id = o.click_id

         INNER JOIN affiliate_settlements s
            ON s.id = si.settlement_id

         ${where}

         ORDER BY si.id DESC

         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
    );

    const [countRows] = await db.execute(
        `SELECT COUNT(*) AS total
         FROM affiliate_settlement_items si
         ${where}`,
        params
    );

    const total = Number(
        countRows[0]?.total || 0
    );

    return {
        settlement: {
            id: settlement.id,
            payment_advice_id: settlement.payment_advice_id,
            currency: settlement.currency,

            bill_gross_amount: settlement.reported_amount,
            advice_final_amount: settlement.final_amount,
            matched_amount: settlement.matched_amount,

            payment_advice_status: settlement.source_payment_status,
            invoice_status: settlement.invoice_status,
            status: settlement.status
        },

        items: rows,

        pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit)
        }
    };
}



async function getUnlinkedSettlementOrders(options = {}) {
    const page = Math.max(
        1,
        Number.parseInt(options.page, 10) || 1
    );

    const limit = Math.min(
        100,
        Math.max(1, Number.parseInt(options.limit, 10) || 20)
    );

    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    const networkCode = normalizeText(options.networkCode);

    if (networkCode) {
        conditions.push("n.code = ?");
        params.push(networkCode.toLowerCase());
    }

    // ================================================
    // DUPLICATE DETECTION
    // ================================================

    const duplicateSettlementCondition = `(
        SELECT COUNT(*)
        FROM affiliate_settlements s2
        WHERE s2.network_id = o.network_id
          AND s2.payment_advice_id = o.payment_advice_id
    ) > 1`;

    const duplicateSettlementItemCondition = `(
        SELECT COUNT(*)
        FROM affiliate_settlement_items si2
        WHERE si2.settlement_id = s.id
          AND si2.order_id = o.id
    ) > 1`;

    // ================================================
    // CURRENCY VALIDATION
    // ================================================

    const currencyMissingCondition = `(
        o.currency IS NULL
        OR TRIM(o.currency) = ''
        OR s.currency IS NULL
        OR TRIM(s.currency) = ''
    )`;

    const currencyMismatchCondition = `(
        UPPER(TRIM(o.currency))
        <> UPPER(TRIM(s.currency))
    )`;

    // ================================================
    // UNRESOLVED REASON
    // Thứ tự CASE xác định nguyên nhân ưu tiên.
    // Mỗi Order chỉ có một unresolved_reason.
    // ================================================

    const unresolvedReasonSql = `
        CASE
            WHEN o.payment_advice_id IS NULL
              OR TRIM(o.payment_advice_id) = ''
                THEN 'PAYMENT_ADVICE_ID_MISSING'

            WHEN s.id IS NULL
                THEN 'SETTLEMENT_NOT_FOUND'

            WHEN ${duplicateSettlementCondition}
                THEN 'DUPLICATE_SETTLEMENT'

            WHEN ${duplicateSettlementItemCondition}
                THEN 'DUPLICATE_SETTLEMENT_ITEM'

            WHEN ${currencyMissingCondition}
                THEN 'CURRENCY_MISSING'

            WHEN ${currencyMismatchCondition}
                THEN 'CURRENCY_MISMATCH'

            WHEN si.id IS NULL
                THEN 'SETTLEMENT_ITEM_NOT_CREATED'

            WHEN si.reconciliation_status = 'conflict'
                THEN 'SETTLEMENT_ITEM_CONFLICT'

            WHEN si.reconciliation_status = 'unmatched'
                THEN 'SETTLEMENT_ITEM_UNMATCHED'

            ELSE 'UNKNOWN'
        END
    `;

    // ================================================
    // UNLINKED CONDITIONS
    // ================================================

    conditions.push(
        `(${unresolvedReasonSql}) <> 'UNKNOWN'`
    );

    const where = `WHERE ${conditions.join(" AND ")}`;

    // ================================================
    // COMMON JOINS
    // Chỉ chọn Settlement và Item mới nhất.
    // Các trường hợp trùng được phát hiện riêng.
    // ================================================

    const joins = `
        FROM affiliate_orders o

        JOIN affiliate_networks n
            ON n.id = o.network_id

        LEFT JOIN affiliate_settlements s
            ON s.id = (
                SELECT s2.id
                FROM affiliate_settlements s2
                WHERE s2.network_id = o.network_id
                  AND s2.payment_advice_id = o.payment_advice_id
                ORDER BY s2.id DESC
                LIMIT 1
            )

        LEFT JOIN affiliate_settlement_items si
            ON si.id = (
                SELECT si2.id
                FROM affiliate_settlement_items si2
                WHERE si2.settlement_id = s.id
                  AND si2.order_id = o.id
                ORDER BY si2.id DESC
                LIMIT 1
            )

        LEFT JOIN affiliate_clicks ac
            ON ac.id = o.click_id
    `;

    // ================================================
    // ORDER LIST
    // ================================================

    const [rows] = await db.execute(
        `SELECT
            o.id,
            o.network_id,
            n.code AS network_code,

            o.external_checkout_id,
            o.external_sub_order_id,
            o.sku_order_id,
            o.product_external_id,
            o.product_name,

            o.order_status,
            o.conversion_time,
            o.delivered_time,

            o.payment_advice_id,
            o.payment_bill_period,
            o.payment_status,

            o.currency,
            o.payout AS gross_reference_amount,
            o.payout,

            o.validity,
            o.attribution_status,
            o.click_id,
            ac.user_id AS attributed_user_id,

            s.id AS settlement_id,
            s.currency AS settlement_currency,
            s.final_amount AS advice_final_amount,
            s.source_payment_status AS payment_advice_status,
            s.status AS settlement_status,

            si.id AS settlement_item_id,
            si.amount AS allocated_net_amount,
            si.reconciliation_status,

            (
                SELECT COUNT(*)
                FROM affiliate_settlements s2
                WHERE s2.network_id = o.network_id
                  AND s2.payment_advice_id = o.payment_advice_id
            ) AS duplicate_settlement_count,

            (
                SELECT COUNT(*)
                FROM affiliate_settlement_items si2
                WHERE si2.settlement_id = s.id
                  AND si2.order_id = o.id
            ) AS duplicate_settlement_item_count,

            (${unresolvedReasonSql}) AS unresolved_reason

        ${joins}
        ${where}

        ORDER BY o.id DESC
        LIMIT ? OFFSET ?`,
        [...params, limit, offset]
    );

    // ================================================
    // TOTAL COUNT
    // ================================================

    const [countRows] = await db.execute(
        `SELECT
            COUNT(DISTINCT o.id) AS total

         ${joins}
         ${where}`,
        params
    );

    // ================================================
    // STATISTICS
    // Mỗi Order chỉ thuộc một nhóm nguyên nhân ưu tiên.
    // Các nhóm này không chồng lấn.
    // ================================================

    const [statRows] = await db.execute(
        `SELECT
            COUNT(DISTINCT o.id) AS total,

            COALESCE(SUM(
                (${unresolvedReasonSql})
                = 'PAYMENT_ADVICE_ID_MISSING'
            ), 0) AS missingAdviceId,

            COALESCE(SUM(
                (${unresolvedReasonSql})
                = 'SETTLEMENT_NOT_FOUND'
            ), 0) AS settlementNotFound,

            COALESCE(SUM(
                (${unresolvedReasonSql})
                = 'DUPLICATE_SETTLEMENT'
            ), 0) AS duplicateSettlement,

            COALESCE(SUM(
                (${unresolvedReasonSql})
                = 'DUPLICATE_SETTLEMENT_ITEM'
            ), 0) AS duplicateSettlementItem,

            COALESCE(SUM(
                (${unresolvedReasonSql})
                = 'CURRENCY_MISSING'
            ), 0) AS currencyMissing,

            COALESCE(SUM(
                (${unresolvedReasonSql})
                = 'CURRENCY_MISMATCH'
            ), 0) AS currencyMismatch,

            COALESCE(SUM(
                (${unresolvedReasonSql})
                = 'SETTLEMENT_ITEM_NOT_CREATED'
            ), 0) AS settlementItemNotCreated,

            COALESCE(SUM(
                (${unresolvedReasonSql})
                = 'SETTLEMENT_ITEM_CONFLICT'
            ), 0) AS settlementItemConflict,

            COALESCE(SUM(
                (${unresolvedReasonSql})
                = 'SETTLEMENT_ITEM_UNMATCHED'
            ), 0) AS settlementItemUnmatched

        ${joins}
        ${where}`,
        params
    );

    const total = Number(
        countRows[0]?.total || 0
    );

    const stats = statRows[0] || {};

    return {
        orders: rows,

        statistics: {
            total: Number(stats.total || 0),

            missingAdviceId: Number(
                stats.missingAdviceId || 0
            ),

            settlementNotFound: Number(
                stats.settlementNotFound || 0
            ),

            duplicateSettlement: Number(
                stats.duplicateSettlement || 0
            ),

            duplicateSettlementItem: Number(
                stats.duplicateSettlementItem || 0
            ),

            settlementItemNotCreated: Number(
                stats.settlementItemNotCreated || 0
            ),

            settlementItemConflict: Number(
                stats.settlementItemConflict || 0
            ),

            settlementItemUnmatched: Number(
                stats.settlementItemUnmatched || 0
            ),

            currencyMissing: Number(
                stats.currencyMissing || 0
            ),

            currencyMismatch: Number(
                stats.currencyMismatch || 0
            )
        },

        pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit)
        }
    };
}



async function getSettlementOrderStatistics(options = {}) {
    const networkCode = normalizeText(options.networkCode);

    const params = [];
    let networkCondition = "";

    if (networkCode) {
        networkCondition = "WHERE n.code = ?";
        params.push(networkCode.toLowerCase());
    }

    // ================================================
    // SETTLEMENT ITEM STATISTICS
    // ================================================

    const [itemRows] = await db.execute(
        `SELECT
            COUNT(*) AS totalItems,

            COALESCE(SUM(
                si.reconciliation_status = 'matched'
            ), 0) AS matchedItems,

            COALESCE(SUM(
                si.reconciliation_status = 'pending'
            ), 0) AS pendingItems,

            COALESCE(SUM(
                si.reconciliation_status = 'unmatched'
            ), 0) AS unmatchedItems,

            COALESCE(SUM(
                si.reconciliation_status = 'conflict'
            ), 0) AS conflictItems

         FROM affiliate_settlement_items si

         JOIN affiliate_settlements s
            ON s.id = si.settlement_id

         JOIN affiliate_networks n
            ON n.id = s.network_id

         ${networkCondition}`,
        params
    );

    // ================================================
    // UNLINKED ORDER STATISTICS
    // Đồng bộ điều kiện với getUnlinkedSettlementOrders().
    // Một Order chỉ được đếm một lần.
    // ================================================

    const unlinkedParams = [];

    const unlinkedNetworkCondition = networkCode
        ? "AND n.code = ?"
        : "";

    if (networkCode) {
        unlinkedParams.push(networkCode.toLowerCase());
    }

    const duplicateSettlementCondition = `(
        SELECT COUNT(*)
        FROM affiliate_settlements ds
        WHERE ds.network_id = o.network_id
          AND ds.payment_advice_id = o.payment_advice_id
    ) > 1`;

    const duplicateSettlementItemCondition = `(
        SELECT COUNT(*)
        FROM affiliate_settlement_items dsi
        WHERE dsi.settlement_id = s.id
          AND dsi.order_id = o.id
    ) > 1`;

    const currencyMissingCondition = `(
        o.currency IS NULL
        OR TRIM(o.currency) = ''
        OR s.currency IS NULL
        OR TRIM(s.currency) = ''
    )`;

    const currencyMismatchCondition = `(
        UPPER(TRIM(o.currency))
        <> UPPER(TRIM(s.currency))
    )`;

    const unresolvedReasonSql = `
        CASE
            WHEN o.payment_advice_id IS NULL
              OR TRIM(o.payment_advice_id) = ''
                THEN 'PAYMENT_ADVICE_ID_MISSING'

            WHEN s.id IS NULL
                THEN 'SETTLEMENT_NOT_FOUND'

            WHEN ${duplicateSettlementCondition}
                THEN 'DUPLICATE_SETTLEMENT'

            WHEN ${duplicateSettlementItemCondition}
                THEN 'DUPLICATE_SETTLEMENT_ITEM'

            WHEN ${currencyMissingCondition}
                THEN 'CURRENCY_MISSING'

            WHEN ${currencyMismatchCondition}
                THEN 'CURRENCY_MISMATCH'

            WHEN si.id IS NULL
                THEN 'SETTLEMENT_ITEM_NOT_CREATED'

            WHEN si.reconciliation_status = 'conflict'
                THEN 'SETTLEMENT_ITEM_CONFLICT'

            WHEN si.reconciliation_status = 'unmatched'
                THEN 'SETTLEMENT_ITEM_UNMATCHED'

            ELSE 'UNKNOWN'
        END
    `;

    const [unlinkedRows] = await db.execute(
        `SELECT
            COUNT(DISTINCT o.id) AS total

         FROM affiliate_orders o

         JOIN affiliate_networks n
            ON n.id = o.network_id

         LEFT JOIN affiliate_settlements s
            ON s.id = (
                SELECT s2.id
                FROM affiliate_settlements s2
                WHERE s2.network_id = o.network_id
                  AND s2.payment_advice_id = o.payment_advice_id
                ORDER BY s2.id DESC
                LIMIT 1
            )

         LEFT JOIN affiliate_settlement_items si
            ON si.id = (
                SELECT si2.id
                FROM affiliate_settlement_items si2
                WHERE si2.settlement_id = s.id
                  AND si2.order_id = o.id
                ORDER BY si2.id DESC
                LIMIT 1
            )

         WHERE (${unresolvedReasonSql}) <> 'UNKNOWN'

         ${unlinkedNetworkCondition}`,
        unlinkedParams
    );

    const stats = itemRows[0] || {};

    return {
        totalItems: Number(stats.totalItems || 0),
        matchedItems: Number(stats.matchedItems || 0),
        pendingItems: Number(stats.pendingItems || 0),
        unmatchedItems: Number(stats.unmatchedItems || 0),
        conflictItems: Number(stats.conflictItems || 0),

        unlinkedOrders: Number(
            unlinkedRows[0]?.total || 0
        ),

        actualPaymentConfirmed: false,
        affiliateCreditsIssued: false
    };
}


async function getSettlementOrders(options = {}) {
    const page = Math.max(1, Number.parseInt(options.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(options.limit, 10) || 20));
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    const networkCode = normalizeText(options.networkCode);
    const status = normalizeSettlementStatus(options.status);
    const settlementId = options.settlementId
        ? positiveSettlementId(options.settlementId)
        : null;
    const search = normalizeText(options.search);

    if (networkCode) {
        conditions.push("n.code = ?");
        params.push(networkCode.toLowerCase());
    }

    if (settlementId) {
        conditions.push("si.settlement_id = ?");
        params.push(settlementId);
    }

    if (status) {
        if (!["pending", "matched", "unmatched", "conflict"].includes(status)) {
            throw new Error("INVALID_AFFILIATE_SETTLEMENT_ITEM_STATUS");
        }

        conditions.push("si.reconciliation_status = ?");
        params.push(status);
    }

    if (search) {
        conditions.push(`(
            CAST(si.order_id AS CHAR) LIKE ?
            OR si.external_checkout_id LIKE ?
            OR si.external_sub_order_id LIKE ?
            OR si.sku_order_id LIKE ?
            OR o.product_name LIKE ?
            OR s.payment_advice_id LIKE ?
        )`);

        const keyword = `%${search}%`;
        params.push(keyword, keyword, keyword, keyword, keyword, keyword);
    }

    const where = conditions.length
        ? `WHERE ${conditions.join(" AND ")}`
        : "";

    const [rows] = await db.execute(
        `SELECT
            si.id,
            si.settlement_id,
            si.order_id,
            si.commission_id,
            si.external_checkout_id,
            si.external_sub_order_id,
            si.sku_order_id,
            si.product_external_id,
            si.amount,
            si.currency,
            si.reconciliation_status,
            si.reconciliation_note,
            si.created_at,
            si.updated_at,
            s.payment_advice_id,
            s.payment_bill_period,
            s.payment_period,
            s.status AS settlement_status,
            o.product_name,
            o.order_status,
            o.payment_status,
            o.payout AS expected_commission,
            o.validity,
            o.attribution_status,
            ac.user_id AS attributed_user_id
         FROM affiliate_settlement_items si
         JOIN affiliate_settlements s ON s.id = si.settlement_id
         JOIN affiliate_networks n ON n.id = s.network_id
         LEFT JOIN affiliate_orders o ON o.id = si.order_id
         LEFT JOIN affiliate_clicks ac ON ac.id = o.click_id
         ${where}
         ORDER BY si.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
    );

    const [countRows] = await db.execute(
        `SELECT COUNT(*) AS total
         FROM affiliate_settlement_items si
         JOIN affiliate_settlements s ON s.id = si.settlement_id
         JOIN affiliate_networks n ON n.id = s.network_id
         LEFT JOIN affiliate_orders o ON o.id = si.order_id
         ${where}`,
        params
    );

    const total = Number(countRows[0]?.total || 0);

    return {
        items: rows,
        pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit)
        },
        statistics: await getSettlementOrderStatistics({ networkCode })
    };
}


async function getSettlements(options = {}) {
    const page = Math.max(1, Number.parseInt(options.page, 10) || 1);
    const limit = Math.min(
        100,
        Math.max(1, Number.parseInt(options.limit, 10) || 20)
    );
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    const networkCode = String(options.networkCode || "").trim();
    const status = String(options.status || "").trim().toLowerCase();
    const search = String(options.search || "").trim();

    if (networkCode) {
        conditions.push("n.code = ?");
        params.push(networkCode);
    }

    if (status) {
        const allowedStatuses = [
            "imported",
            "reconciling",
            "confirmed",
            "rejected"
        ];

        if (!allowedStatuses.includes(status)) {
            throw new Error("INVALID_AFFILIATE_SETTLEMENT_STATUS");
        }

        conditions.push("s.status = ?");
        params.push(status);
    }

    if (search) {
        conditions.push(`(
            s.payment_advice_id LIKE ?
            OR s.payment_bill_period LIKE ?
            OR s.payment_period LIKE ?
            OR s.source_file_name LIKE ?
        )`);

        const keyword = `%${search}%`;
        params.push(keyword, keyword, keyword, keyword);
    }

    const where = conditions.length
        ? `WHERE ${conditions.join(" AND ")}`
        : "";

    const [rows] = await db.execute(
        `SELECT
            s.id,
            s.network_id,
            n.code AS network_code,
            n.name AS network_name,
            s.payment_advice_id,
            s.payment_bill_period,
            s.payment_period,
            s.advice_generated_at,
            s.status_updated_at,
            s.source_payment_status,
            s.invoice_status,
            s.currency,
            s.reported_amount,
            s.final_amount,
            s.matched_amount,
            s.status,
            s.source_file_name,
            s.total_rows,
            s.matched_rows,
            s.unmatched_rows,
            s.created_by,
            s.confirmed_by,
            s.confirmed_at,
            s.rejected_by,
            s.rejected_at,
            s.created_at,
            s.updated_at,
            (
                SELECT COUNT(*)
                FROM affiliate_settlement_items si
                WHERE si.settlement_id = s.id
            ) AS item_count,
            (
                SELECT COUNT(*)
                FROM affiliate_settlement_items si
                WHERE si.settlement_id = s.id
                  AND si.reconciliation_status = 'matched'
            ) AS matched_item_count,
            (
                SELECT COUNT(*)
                FROM affiliate_settlement_items si
                WHERE si.settlement_id = s.id
                  AND si.reconciliation_status IN ('pending', 'unmatched', 'conflict')
            ) AS unresolved_item_count
         FROM affiliate_settlements s
         JOIN affiliate_networks n
            ON n.id = s.network_id
         ${where}
         ORDER BY s.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
    );

    const [countRows] = await db.execute(
        `SELECT COUNT(*) AS total
         FROM affiliate_settlements s
         JOIN affiliate_networks n
            ON n.id = s.network_id
         ${where}`,
        params
    );

    const [statRows] = await db.execute(
        `SELECT
            COUNT(*) AS total,
            COALESCE(SUM(s.status = 'imported'), 0) AS imported,
            COALESCE(SUM(s.status = 'reconciling'), 0) AS reconciling,
            COALESCE(SUM(s.status = 'confirmed'), 0) AS confirmed,
            COALESCE(SUM(s.status = 'rejected'), 0) AS rejected,
            COALESCE(SUM(s.reported_amount), 0) AS reported_amount,
            COALESCE(SUM(s.matched_amount), 0) AS matched_amount
         FROM affiliate_settlements s
         JOIN affiliate_networks n
            ON n.id = s.network_id
         ${where}`,
        params
    );

    const stats = statRows[0] || {};

    return {
        settlements: rows,
        statistics: {
            total: Number(stats.total || 0),
            imported: Number(stats.imported || 0),
            reconciling: Number(stats.reconciling || 0),
            confirmed: Number(stats.confirmed || 0),
            rejected: Number(stats.rejected || 0),
            reportedAmount: String(stats.reported_amount || "0"),
            matchedAmount: String(stats.matched_amount || "0")
        },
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



async function getSettlementDetail(settlementId) {
    const id = positiveSettlementId(settlementId);

    // =====================================================
    // 1. SETTLEMENT INFORMATION
    // =====================================================

    const [settlementRows] = await db.execute(
        `SELECT
            s.*,
            n.code AS network_code,
            n.name AS network_name,
            (
                SELECT COUNT(*)
                FROM affiliate_settlement_items si
                WHERE si.settlement_id = s.id
            ) AS item_count
         FROM affiliate_settlements s
         JOIN affiliate_networks n
            ON n.id = s.network_id
         WHERE s.id = ?
         LIMIT 1`,
        [id]
    );

    if (!settlementRows.length) {
        throw new Error("AFFILIATE_SETTLEMENT_NOT_FOUND");
    }

    const settlement = settlementRows[0];

    // =====================================================
    // 2. PAYMENT BILL AND PAYMENT ADVICE REPORTS
    // =====================================================

    const [reportRows] = await db.execute(
        `SELECT
            r.id,
            r.import_id,
            r.report_type,

            i.source_file_name,
            i.source_file_hash,
            i.status AS import_status,
            i.created_at AS import_created_at,

            r.source_row_number,
            r.payment_advice_id,
            r.bill_cycle,
            r.currency,
            r.approved_commission,
            r.payment_bill_period,
            r.payment_status,
            r.invoice_status,
            r.final_amount,
            r.payment_period,
            r.advice_generated_at,
            r.status_updated_at,
            r.reconciliation_status,
            r.reconciliation_note,
            r.raw_data,
            r.created_at,
            r.updated_at

         FROM affiliate_settlement_import_rows r

         JOIN affiliate_settlement_imports i
            ON i.id = r.import_id

         WHERE r.payment_advice_id = ?
           AND i.network_id = ?
           AND r.report_type IN (
                'payment_bill',
                'payment_advice'
           )

         ORDER BY
            CASE r.report_type
                WHEN 'payment_bill' THEN 1
                WHEN 'payment_advice' THEN 2
                ELSE 3
            END,
            i.created_at DESC,
            i.id DESC,
            r.id ASC`,
        [
            settlement.payment_advice_id,
            settlement.network_id
        ]
    );

    // =====================================================
    // 3. SETTLEMENT ITEMS AND ORDER CONFIRMATIONS
    // =====================================================

    const [itemRows] = await db.execute(
        `SELECT
            si.id,
            si.settlement_id,
            si.order_id,
            si.commission_id,
            si.external_checkout_id,
            si.external_sub_order_id,
            si.sku_order_id,
            si.product_external_id,
            si.amount,
            si.currency,
            si.reconciliation_status,
            si.reconciliation_note,
            si.source_record_hash,
            si.created_at,
            si.updated_at,

            o.product_name,
            o.order_status,
            o.conversion_time,
            o.fulfilled_time,
            o.payout AS order_payout,
            o.payment_status AS order_payment_status,
            o.payment_advice_id AS order_payment_advice_id,
            o.payment_bill_period,
            o.validity,
            o.attribution_status,
            o.sub_id_1,
            o.sub_id_3,
            o.click_id,

            ac.user_id AS attributed_user_id,
            pc_rollup.confirmation_count,
            pc.id AS confirmation_id,
            pc.status AS confirmation_status,
            pc.proof_reference,
            pc.confirmation_note,
            pc.confirmed_by,
            pc.confirmed_at

         FROM affiliate_settlement_items si

         LEFT JOIN affiliate_orders o
            ON o.id = si.order_id

         LEFT JOIN affiliate_clicks ac
            ON ac.id = o.click_id

         LEFT JOIN (
            SELECT
                order_id,
                COUNT(*) AS confirmation_count,
                MAX(
                    CASE
                        WHEN status = 'confirmed' THEN id
                        ELSE NULL
                    END
                ) AS confirmation_id
            FROM affiliate_order_payment_confirmations
            GROUP BY order_id
         ) pc_rollup
            ON pc_rollup.order_id = o.id

         LEFT JOIN affiliate_order_payment_confirmations pc
            ON pc.id = pc_rollup.confirmation_id

         WHERE si.settlement_id = ?

         ORDER BY si.id DESC`,
        [id]
    );

    // =====================================================
    // 4. SUMMARY
    // =====================================================

    const countStatus = status =>
        itemRows.filter(
            row => row.reconciliation_status === status
        ).length;

    const confirmedItems = itemRows.filter(
        row => row.confirmation_status === "confirmed"
    ).length;

    const reportSummary = {
        paymentBill: reportRows.filter(
            row => row.report_type === "payment_bill"
        ).length,

        paymentAdvice: reportRows.filter(
            row => row.report_type === "payment_advice"
        ).length
    };

    return {
        settlement,

        reports: reportRows,

        reportSummary,

        items: itemRows,

        summary: {
            reportRows: reportRows.length,
            paymentBillRows: reportSummary.paymentBill,
            paymentAdviceRows: reportSummary.paymentAdvice,

            totalItems: itemRows.length,
            matchedItems: countStatus("matched"),
            pendingItems: countStatus("pending"),
            unmatchedItems: countStatus("unmatched"),
            conflictItems: countStatus("conflict"),

            confirmedPaymentItems: confirmedItems,
            unconfirmedPaymentItems:
                itemRows.length - confirmedItems,

            actualPaymentConfirmed:
                confirmedItems > 0,

            affiliateCreditsIssued: itemRows.some(
                row => Boolean(row.commission_id)
            )
        }
    };
}

function parseSettlementRawData(value) {
    if (!value) return {};

    if (typeof value === "object" && !Buffer.isBuffer(value)) {
        return value;
    }

    try {
        const parsed = JSON.parse(String(value));
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
}

function requireSettlementActor(actorId) {
    const value = String(actorId ?? "").trim();

    if (!/^[1-9]\d*$/.test(value)) {
        throw new Error("AFFILIATE_SETTLEMENT_ACTOR_REQUIRED");
    }

    return value;
}

function requireSettlementText(value, errorCode, maxLength) {
    const result = normalizeText(value);

    if (!result || result.length > maxLength) {
        throw new Error(errorCode);
    }

    return result;
}



async function confirmSettlement(settlementId, payload = {}, actorId) {
    const id = positiveSettlementId(settlementId);
    const confirmedBy = requireSettlementActor(actorId);

    const proofReference = requireSettlementText(
        payload.proofReference,
        "AFFILIATE_SETTLEMENT_PROOF_REFERENCE_REQUIRED",
        255
    );

    const confirmationNote = requireSettlementText(
        payload.confirmationNote,
        "AFFILIATE_SETTLEMENT_CONFIRMATION_NOTE_REQUIRED",
        2000
    );

    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        // =====================================================
        // 1. LOCK SETTLEMENT
        // =====================================================

        const [settlementRows] = await conn.execute(
            `SELECT
                s.*,
                n.code AS network_code
             FROM affiliate_settlements s
             INNER JOIN affiliate_networks n
                ON n.id = s.network_id
             WHERE s.id = ?
             LIMIT 1
             FOR UPDATE`,
            [id]
        );

        if (!settlementRows.length) {
            throw new Error("AFFILIATE_SETTLEMENT_NOT_FOUND");
        }

        const settlement = settlementRows[0];

        if (settlement.status === "confirmed") {
            throw new Error("AFFILIATE_SETTLEMENT_ALREADY_CONFIRMED");
        }

        if (settlement.status === "rejected") {
            throw new Error("AFFILIATE_SETTLEMENT_ALREADY_REJECTED");
        }

        // =====================================================
        // 2. VALIDATE SETTLEMENT INFORMATION
        // =====================================================

        if (
            String(settlement.network_code || "").toLowerCase() !==
            "lazada"
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_NETWORK_NOT_SUPPORTED"
            );
        }

        if (!normalizeText(settlement.payment_advice_id)) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_PAYMENT_ADVICE_REQUIRED"
            );
        }

        if (
            normalizeCompareValue(settlement.currency) !== "VND"
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_CURRENCY_MUST_BE_VND"
            );
        }

        if (
            normalizeCompareValue(
                settlement.source_payment_status
            ) !== "PAID"
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_SOURCE_PAYMENT_NOT_PAID"
            );
        }

        const settlementRawData = parseSettlementRawData(
            settlement.raw_data
        );

        if (settlementRawData.reportPairMatched !== true) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_REPORTS_NOT_RECONCILED"
            );
        }

        // =====================================================
        // 3. LOCK ALL ORDERS AND THEIR SETTLEMENT ITEMS
        // =====================================================

        const [orderRows] = await conn.execute(
            `SELECT
                o.id AS order_id,
                o.network_id,
                o.payment_advice_id,
                o.payment_status,
                o.validity,
                o.order_status,
                o.returned_time,
                o.currency,
                o.payout,

                o.sub_id_1,
                o.sub_id_3,
                o.click_id,
                o.attribution_status,

                si.id AS settlement_item_id,
                si.amount AS item_amount,
                si.currency AS item_currency,
                si.reconciliation_status

             FROM affiliate_orders o

             LEFT JOIN affiliate_settlement_items si
                ON si.settlement_id = ?
               AND si.order_id = o.id

             WHERE o.network_id = ?
               AND o.payment_advice_id = ?

             ORDER BY o.id ASC

             FOR UPDATE`,
            [
                id,
                settlement.network_id,
                settlement.payment_advice_id
            ]
        );

        if (!orderRows.length) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_ORDERS_NOT_FOUND"
            );
        }

        // =====================================================
        // 4. LOCK AND VERIFY ALL SETTLEMENT ITEMS
        // =====================================================

        const [itemIntegrityRows] = await conn.execute(
            `SELECT
                si.id,
                si.order_id,
                o.id AS linked_order_id,
                o.network_id AS order_network_id,
                o.payment_advice_id AS order_payment_advice_id

             FROM affiliate_settlement_items si

             LEFT JOIN affiliate_orders o
                ON o.id = si.order_id

             WHERE si.settlement_id = ?

             ORDER BY si.id ASC

             FOR UPDATE`,
            [id]
        );

        // Mỗi Order phải có đúng một Settlement Item.
        const orderIds = new Set(
            orderRows.map(row => String(row.order_id))
        );

        const itemOrderIds = new Set(
            itemIntegrityRows.map(row => String(row.order_id))
        );

        const itemIds = new Set(
            itemIntegrityRows.map(row => String(row.id))
        );

        if (
            orderIds.size !== orderRows.length ||
            itemOrderIds.size !== itemIntegrityRows.length ||
            itemIds.size !== itemIntegrityRows.length ||
            itemIntegrityRows.length !== orderRows.length
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_ITEM_COUNT_MISMATCH"
            );
        }

        // Kiểm tra từng Item có liên kết đúng Order,
        // Network và Payment Advice.
        for (const item of itemIntegrityRows) {
            if (
                !item.linked_order_id ||
                !orderIds.has(String(item.order_id)) ||
                String(item.order_network_id) !==
                    String(settlement.network_id) ||
                normalizeCompareValue(
                    item.order_payment_advice_id
                ) !== normalizeCompareValue(
                    settlement.payment_advice_id
                )
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORPHAN_OR_INVALID_ITEMS"
                );
            }
        }

        // =====================================================
        // 5. VERIFY EACH ORDER AND USER ATTRIBUTION
        // =====================================================

        const terminalStatuses = [
            "cancelled",
            "canceled",
            "returned",
            "refunded",
            "rejected",
            "invalid"
        ];

        for (const order of orderRows) {
            // Settlement Item phải tồn tại.
            if (!order.settlement_item_id) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_ITEM_MISSING"
                );
            }

            // Item phải được đối soát thành công.
            if (order.reconciliation_status !== "matched") {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_ITEMS_UNRESOLVED"
                );
            }

            // Payment Advice phải khớp.
            if (
                normalizeCompareValue(
                    order.payment_advice_id
                ) !== normalizeCompareValue(
                    settlement.payment_advice_id
                )
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_ADVICE_MISMATCH"
                );
            }

            // Network phải khớp.
            if (
                String(order.network_id) !==
                String(settlement.network_id)
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_NETWORK_MISMATCH"
                );
            }

            // Currency phải là VND.
            if (
                normalizeCompareValue(order.currency) !== "VND" ||
                normalizeCompareValue(order.item_currency) !== "VND"
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_CURRENCY_INVALID"
                );
            }

            // Chỉ chấp nhận đơn đã thanh toán và hợp lệ.
            if (
                normalizeSettlementStatus(
                    order.payment_status
                ) !== "paid" ||
                normalizeSettlementStatus(
                    order.validity
                ) !== "valid"
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_NOT_ELIGIBLE"
                );
            }

            // Không chấp nhận đơn đã hoàn trả hoặc bị hủy.
            if (
                order.returned_time ||
                terminalStatuses.includes(
                    normalizeSettlementStatus(
                        order.order_status
                    )
                ) ||
                terminalStatuses.includes(
                    normalizeSettlementStatus(
                        order.validity
                    )
                )
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_TERMINAL"
                );
            }

            // =================================================
            // 5.1. VERIFY CLICK CODE
            // =================================================

            const clickCode = String(
                order.sub_id_1 || ""
            ).trim();

            if (!clickCode) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_CLICK_CODE_MISSING"
                );
            }

            // Tìm Click bằng mã chính xác trong cùng Network.
            // LIMIT 2 để phát hiện trường hợp nhiều Click trùng mã.
            const [clickRows] = await conn.execute(
                `SELECT
                    id,
                    click_code,
                    tracking_sub_id,
                    user_id,
                    network_id,
                    attribution_status

                 FROM affiliate_clicks

                 WHERE network_id = ?
                   AND (
                        BINARY tracking_sub_id = BINARY ?
                        OR BINARY click_code = BINARY ?
                   )

                 ORDER BY id ASC

                 LIMIT 2

                 FOR UPDATE`,
                [
                    order.network_id,
                    clickCode,
                    clickCode
                ]
            );

            if (clickRows.length === 0) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_CLICK_NOT_FOUND"
                );
            }

            if (clickRows.length > 1) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_CLICK_AMBIGUOUS"
                );
            }

            const click = clickRows[0];

            // Click phải có User thực tế.
            if (!click.user_id) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_USER_ATTRIBUTION_INVALID"
                );
            }

            // Click phải thuộc cùng Network.
            if (
                String(click.network_id) !==
                String(order.network_id)
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_CLICK_NETWORK_MISMATCH"
                );
            }

            // Click Code phải khớp chính xác sub_id_1.
            const normalizedOrderClickCode =
                normalizeCompareValue(clickCode);

            const normalizedTrackingSubId =
                normalizeCompareValue(click.tracking_sub_id);

            const normalizedClickCode =
                normalizeCompareValue(click.click_code);

            if (
                normalizedOrderClickCode !== normalizedTrackingSubId &&
                normalizedOrderClickCode !== normalizedClickCode
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_CLICK_CODE_MISMATCH"
                );
            }

            // Order phải được liên kết với chính Click này.
            // Không tự ý thay đổi click_id tại bước xác nhận.
            if (
                !order.click_id ||
                String(order.click_id) !== String(click.id)
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_CLICK_LINK_MISMATCH"
                );
            }

            // Không sử dụng sub_id_3 để xác định User.
            // User thực tế được xác định từ affiliate_clicks.user_id.

            // =================================================
            // 5.2. EXACT DECIMAL AMOUNT COMPARISON
            // =================================================

            let orderAmount;
            let itemAmount;

            try {
                orderAmount = decimalToMinorUnits(
                    order.payout
                );

                itemAmount = decimalToMinorUnits(
                    order.item_amount
                );
            } catch {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_AMOUNT_INVALID"
                );
            }

            if (
                orderAmount === null ||
                itemAmount === null ||
                orderAmount <= 0n ||
                itemAmount <= 0n
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_AMOUNT_INVALID"
                );
            }

            // Không làm tròn và không dùng Number để so sánh tiền.
            if (itemAmount !== orderAmount) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ORDER_AMOUNT_MISMATCH"
                );
            }
        }

        // =====================================================
        // 6. BUILD MANUAL PAYMENT CONFIRMATION
        // =====================================================

        const now = new Date()
            .toISOString()
            .slice(0, 19)
            .replace("T", " ");

        const confirmation = {
            proofReference,
            confirmationNote,
            confirmedBy,
            confirmedAt: now,
            method: "admin_manual_attestation"
        };

        const nextRawData = {
            ...settlementRawData,
            actualPaymentConfirmation: confirmation
        };

        // =====================================================
        // 7. UPDATE SETTLEMENT ATOMICALLY
        // =====================================================

        const [updateResult] = await conn.execute(
            `UPDATE affiliate_settlements
             SET status = 'confirmed',
                 confirmed_by = ?,
                 confirmed_at = NOW(),
                 raw_data = ?,
                 updated_at = NOW()
             WHERE id = ?
               AND status NOT IN ('confirmed', 'rejected')`,
            [
                confirmedBy,
                JSON.stringify(nextRawData),
                id
            ]
        );

        if (!updateResult.affectedRows) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_CONFIRMATION_CONFLICT"
            );
        }

        // =====================================================
        // 8. COMMIT
        // =====================================================

        await conn.commit();

        return {
            success: true,
            settlementId: id,
            status: "confirmed",
            confirmedBy,
            confirmedAt: now,
            proofReference,
            verifiedOrderCount: orderRows.length,
            actualPaymentConfirmed: true,
            affiliateCreditsIssued: false
        };

    } catch (error) {
        await conn.rollback();
        throw error;

    } finally {
        conn.release();
    }
}

async function rejectSettlement(settlementId, rejectionReason, actorId) {
    const id = positiveSettlementId(settlementId);
    const rejectedBy = requireSettlementActor(actorId);

    const reason = requireSettlementText(
        rejectionReason,
        "AFFILIATE_SETTLEMENT_REJECTION_REASON_REQUIRED",
        2000
    );

    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        const [rows] = await conn.execute(
            `SELECT id, status
             FROM affiliate_settlements
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [id]
        );

        if (!rows.length) {
            throw new Error("AFFILIATE_SETTLEMENT_NOT_FOUND");
        }

        if (rows[0].status === "confirmed") {
            throw new Error("AFFILIATE_SETTLEMENT_ALREADY_CONFIRMED");
        }

        if (rows[0].status === "rejected") {
            throw new Error("AFFILIATE_SETTLEMENT_ALREADY_REJECTED");
        }

        const [result] = await conn.execute(
            `UPDATE affiliate_settlements
             SET status = 'rejected',
                 rejected_by = ?,
                 rejected_at = NOW(),
                 rejection_reason = ?,
                 updated_at = NOW()
             WHERE id = ?
               AND status NOT IN ('confirmed', 'rejected')`,
            [
                rejectedBy,
                reason,
                id
            ]
        );

        if (!result.affectedRows) {
            throw new Error("AFFILIATE_SETTLEMENT_REJECTION_CONFLICT");
        }

        await conn.commit();

        return {
            success: true,
            settlementId: id,
            status: "rejected",
            rejectedBy,
            rejectionReason: reason,
            affiliateCreditsIssued: false
        };
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}



async function confirmOrderPayment(orderId, payload = {}, actorId) {
    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        const actor = requireSettlementActor(actorId);

        const normalize = value =>
            String(value ?? "").trim();

        const normalizeStatus = value =>
            normalize(value).toLowerCase();

        const normalizePeriod = value =>
            normalize(value)
                .toLowerCase()
                .replace(/[\s~\-]/g, "");

        // =====================================================
        // 1. LOCK AND VALIDATE ORDER
        // =====================================================

        const [orderRows] = await conn.execute(
            `SELECT
                o.*,
                n.code AS network_code,
                c.id AS attributed_click_id,
                c.user_id AS attributed_user_id,
                c.product_id AS attributed_product_id,
                c.network_id AS click_network_id,
                c.click_code,
                c.tracking_sub_id
             FROM affiliate_orders o
             JOIN affiliate_networks n
                ON n.id = o.network_id
             LEFT JOIN affiliate_clicks c
                ON c.id = o.click_id
             WHERE o.id = ?
             LIMIT 1
             FOR UPDATE`,
            [orderId]
        );

        const order = orderRows[0];

        if (!order) {
            throw new Error("AFFILIATE_ORDER_NOT_FOUND");
        }

        if (normalizeStatus(order.payment_status) !== "paid") {
            throw new Error("AFFILIATE_ORDER_PAYMENT_NOT_READY");
        }

        if (normalizeStatus(order.validity) !== "valid") {
            throw new Error("AFFILIATE_ORDER_INVALID");
        }

        const terminalStatuses = [
            "cancelled",
            "canceled",
            "returned",
            "refunded",
            "rejected",
            "invalid"
        ];

        if (
            terminalStatuses.includes(
                normalizeStatus(order.order_status)
            ) ||
            order.returned_time
        ) {
            throw new Error("AFFILIATE_ORDER_INVALID");
        }

        if (normalizeStatus(order.currency).toUpperCase() !== "VND") {
            throw new Error("AFFILIATE_ORDER_CURRENCY_INVALID");
        }

        // =====================================================
        // 2. VERIFY ATTRIBUTION
        // =====================================================

        if (
            !order.click_id ||
            !order.attributed_click_id ||
            !order.attributed_user_id ||
            normalizeStatus(order.attribution_status) !== "matched"||
            String(order.click_network_id) !== String(order.network_id)
        ) {
            throw new Error(
                "AFFILIATE_ORDER_ATTRIBUTION_INVALID"
            );
        }

        const orderSubId = normalize(order.sub_id_1);
        const clickCode = normalize(order.click_code);
        const trackingSubId = normalize(order.tracking_sub_id);

        if (
            !orderSubId ||
            (
                orderSubId !== clickCode &&
                orderSubId !== trackingSubId
            )
        ) {
            throw new Error(
                "AFFILIATE_ORDER_ATTRIBUTION_INVALID"
            );
        }

        const expectedUserId = normalize(order.sub_id_3)
            .replace(/^u/i, "");

        const expectedProductId = normalize(order.sub_id_4)
            .replace(/^p/i, "");

        const userMatched = Boolean(
            /^\d+$/.test(expectedUserId) &&
            String(order.attributed_user_id) === expectedUserId
        );

        const productMatched = Boolean(
            expectedProductId &&
            String(order.attributed_product_id) === expectedProductId
        );

        if (!userMatched || !productMatched) {
            throw new Error(
                "AFFILIATE_ORDER_ATTRIBUTION_INVALID"
            );
        }

        if (normalizeStatus(order.network_code) !== "lazada") {
            throw new Error("AFFILIATE_NETWORK_NOT_SUPPORTED");
        }

        const adviceId = normalize(order.payment_advice_id);

        if (!adviceId) {
            throw new Error(
                "AFFILIATE_PAYMENT_ADVICE_REQUIRED"
            );
        }

        // =====================================================
        // 3. LOCK AND VALIDATE SETTLEMENT
        // =====================================================

        const [settlementRows] = await conn.execute(
            `SELECT *
             FROM affiliate_settlements
             WHERE network_id = ?
               AND payment_advice_id = ?
               AND status <> 'rejected'
             ORDER BY id DESC
             LIMIT 2
             FOR UPDATE`,
            [order.network_id, adviceId]
        );

        if (settlementRows.length !== 1) {
            throw new Error(
                settlementRows.length
                    ? "AFFILIATE_SETTLEMENT_AMBIGUOUS"
                    : "AFFILIATE_SETTLEMENT_NOT_FOUND"
            );
        }

        const settlement = settlementRows[0];

        if (normalizeStatus(settlement.currency).toUpperCase() !== "VND") {
            throw new Error(
                "AFFILIATE_SETTLEMENT_CURRENCY_INVALID"
            );
        }

        if (normalizeStatus(settlement.source_payment_status) !== "paid") {
            throw new Error(
                "AFFILIATE_SETTLEMENT_SOURCE_PAYMENT_NOT_PAID"
            );
        }

        const settlementRawData = parseSettlementRawData(
            settlement.raw_data
        );

        if (
            !settlementRawData ||
            settlementRawData.reconciliationType !== "report_level" ||
            settlementRawData.reportPairMatched !== true
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_REPORT_PAIR_NOT_MATCHED"
            );
        }

        // =====================================================
        // 4. VERIFY EXACT RECONCILED IMPORTS
        // =====================================================

        const billImportId = positiveSettlementId(
            settlementRawData.paymentBillImportId
        );

        const adviceImportId = positiveSettlementId(
            settlementRawData.paymentAdviceImportId
        );

        if (!billImportId) {
            throw new Error(
                "AFFILIATE_PAYMENT_BILL_IMPORT_INVALID"
            );
        }

        if (!adviceImportId) {
            throw new Error(
                "AFFILIATE_PAYMENT_ADVICE_IMPORT_INVALID"
            );
        }

        if (String(billImportId) === String(adviceImportId)) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_REPORT_IMPORT_INVALID"
            );
        }

        const expectedBillRows = Number(
            settlementRawData.paymentBillRows
        );

        const expectedAdviceRows = Number(
            settlementRawData.paymentAdviceRows
        );

        if (
            !Number.isSafeInteger(expectedBillRows) ||
            expectedBillRows <= 0 ||
            expectedAdviceRows !== 1
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_REPORT_ROW_COUNT_INVALID"
            );
        }

        const [importRows] = await conn.execute(
            `SELECT
                i.id AS import_id,
                i.network_id,
                i.status AS import_status,

                r.id AS row_id,
                r.report_type,
                r.payment_advice_id,
                r.currency,
                r.payment_status,
                r.invoice_status,
                r.reconciliation_status,
                r.approved_commission,
                r.final_amount,
                r.payment_bill_period,
                r.payment_period,
                r.bill_cycle

             FROM affiliate_settlement_import_rows r

             JOIN affiliate_settlement_imports i
                ON i.id = r.import_id

             WHERE i.network_id = ?
               AND i.id IN (?, ?)
               AND i.status IN ('success', 'partial')
               AND r.payment_advice_id = ?
               AND r.report_type IN (
                    'payment_bill',
                    'payment_advice'
               )

             ORDER BY
                r.report_type ASC,
                r.id ASC

             FOR UPDATE`,
            [
                order.network_id,
                billImportId,
                adviceImportId,
                adviceId
            ]
        );

        const billRows = importRows.filter(
            row =>
                String(row.import_id) === String(billImportId) &&
                row.report_type === "payment_bill"
        );

        const adviceRows = importRows.filter(
            row =>
                String(row.import_id) === String(adviceImportId) &&
                row.report_type === "payment_advice"
        );

        if (
            billRows.length !== expectedBillRows ||
            adviceRows.length !== expectedAdviceRows
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_REPORT_ROW_COUNT_MISMATCH"
            );
        }

        // =====================================================
        // 5. VALIDATE ALL PAYMENT BILL ROWS
        // =====================================================

        let aggregatedBillAmount = 0n;

        for (const billRow of billRows) {
            if (
                normalize(billRow.payment_advice_id) !== adviceId
            ) {
                throw new Error(
                    "AFFILIATE_PAYMENT_BILL_ADVICE_MISMATCH"
                );
            }

            if (
                normalizeStatus(billRow.reconciliation_status) !== "matched"
            ) {
                throw new Error(
                    "AFFILIATE_PAYMENT_BILL_NOT_MATCHED"
                );
            }

            if (normalizeStatus(billRow.currency).toUpperCase() !== "VND") {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_CURRENCY_INVALID"
                );
            }

            if (normalizeStatus(billRow.payment_status) !== "paid") {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_SOURCE_PAYMENT_NOT_PAID"
                );
            }

            let rowAmount;

            try {
                rowAmount = decimalToMinorUnits(
                    billRow.approved_commission
                );
            } catch {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_AMOUNT_INVALID"
                );
            }

            if (rowAmount === null || rowAmount <= 0n) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_AMOUNT_INVALID"
                );
            }

            aggregatedBillAmount += rowAmount;
        }

        // =====================================================
        // 6. VALIDATE PAYMENT ADVICE
        // =====================================================

        const advice = adviceRows[0];

        if (normalize(advice.payment_advice_id) !== adviceId) {
            throw new Error(
                "AFFILIATE_PAYMENT_ADVICE_ID_MISMATCH"
            );
        }

        if (
            normalizeStatus(advice.reconciliation_status) !== "matched"
        ) {
            throw new Error(
                "AFFILIATE_PAYMENT_ADVICE_NOT_MATCHED"
            );
        }

        // Advice Currency được phép NULL/rỗng.
        // Nếu có giá trị thì bắt buộc phải là VND.
        const adviceCurrency = normalize(advice.currency).toUpperCase();

        if (adviceCurrency && adviceCurrency !== "VND") {
            throw new Error(
                "AFFILIATE_SETTLEMENT_CURRENCY_INVALID"
            );
        }

        if (normalizeStatus(advice.payment_status) !== "paid") {
            throw new Error(
                "AFFILIATE_SETTLEMENT_SOURCE_PAYMENT_NOT_PAID"
            );
        }

        // =====================================================
        // 7. VALIDATE GROSS / NET AMOUNTS
        // =====================================================

        let adviceFinalAmount;
        let storedBillAmount;
        let storedAdviceAmount;
        let settlementFinalAmount;
        let settlementReportedAmount;

        try {
            adviceFinalAmount = decimalToMinorUnits(
                advice.final_amount
            );

            storedBillAmount = decimalToMinorUnits(
                settlementRawData.billAmount
            );

            storedAdviceAmount = decimalToMinorUnits(
                settlementRawData.adviceFinalAmount
            );

            settlementFinalAmount = decimalToMinorUnits(
                settlement.final_amount
            );

            settlementReportedAmount = decimalToMinorUnits(
                settlement.reported_amount
            );
        } catch {
            throw new Error(
                "AFFILIATE_SETTLEMENT_AMOUNT_INVALID"
            );
        }

        if (
            adviceFinalAmount === null ||
            storedBillAmount === null ||
            storedAdviceAmount === null ||
            settlementFinalAmount === null ||
            settlementReportedAmount === null ||
            adviceFinalAmount <= 0n ||
            storedBillAmount <= 0n ||
            storedAdviceAmount <= 0n ||
            settlementFinalAmount <= 0n ||
            settlementReportedAmount <= 0n
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_AMOUNT_INVALID"
            );
        }

        // Bill Gross = metadata Bill Gross.
        if (aggregatedBillAmount !== storedBillAmount) {
            throw new Error(
                "AFFILIATE_PAYMENT_BILL_AGGREGATE_MISMATCH"
            );
        }

        // Advice Net = metadata Advice Net.
        if (adviceFinalAmount !== storedAdviceAmount) {
            throw new Error(
                "AFFILIATE_PAYMENT_ADVICE_AMOUNT_MISMATCH"
            );
        }

        // Settlement Final Amount = Advice Net.
        if (settlementFinalAmount !== adviceFinalAmount) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_FINAL_AMOUNT_MISMATCH"
            );
        }

        // Settlement Reported Amount = Bill Gross.
        if (settlementReportedAmount !== aggregatedBillAmount) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_REPORTED_AMOUNT_MISMATCH"
            );
        }

        // Không so sánh Bill Gross với Advice Net.

        // =====================================================
        // 8. VALIDATE REPORT PERIOD
        // =====================================================

        const advicePeriod = normalizePeriod(
            advice.payment_period
        );

        const billPeriodsValid = billRows.every(row => {
            const billPeriod = normalizePeriod(
                row.payment_bill_period
            );

            return Boolean(
                billPeriod &&
                advicePeriod &&
                billPeriod === advicePeriod
            );
        });

        const orderBillPeriod = normalizePeriod(
            order.payment_bill_period
        );

        const settlementBillPeriod = normalizePeriod(
            settlement.payment_bill_period
        );

        if (
            !billPeriodsValid ||
            (
                orderBillPeriod &&
                advicePeriod &&
                orderBillPeriod !== advicePeriod
            ) ||
            (
                orderBillPeriod &&
                settlementBillPeriod &&
                orderBillPeriod !== settlementBillPeriod
            )
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_REPORT_PERIOD_MISMATCH"
            );
        }

        // =====================================================
        // 9. VERIFY ALL SETTLEMENT ITEMS AND NET ALLOCATION
        // =====================================================

        const [itemRows] = await conn.execute(
            `SELECT
                id,
                settlement_id,
                order_id,
                amount,
                currency,
                reconciliation_status
             FROM affiliate_settlement_items
             WHERE settlement_id = ?
             ORDER BY id ASC
             FOR UPDATE`,
            [settlement.id]
        );

        if (!itemRows.length) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_ITEM_NOT_FOUND"
            );
        }

        let allocatedNetAmount = 0n;

        for (const settlementItem of itemRows) {
            if (
                normalizeStatus(settlementItem.reconciliation_status) !== "matched"
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_ITEM_NOT_MATCHED"
                );
            }

            if (
                normalizeStatus(settlementItem.currency).toUpperCase() !== "VND"
            ) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_CURRENCY_INVALID"
                );
            }

            let amount;

            try {
                amount = decimalToMinorUnits(
                    settlementItem.amount
                );
            } catch {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_AMOUNT_INVALID"
                );
            }

            if (amount === null || amount <= 0n) {
                throw new Error(
                    "AFFILIATE_SETTLEMENT_AMOUNT_INVALID"
                );
            }

            allocatedNetAmount += amount;
        }

        // Tổng Net phân bổ phải bằng Advice Final Amount.
        if (allocatedNetAmount !== adviceFinalAmount) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_NET_ALLOCATION_MISMATCH"
            );
        }

        // Xác minh đúng một Item của Order hiện tại.
        const orderItems = itemRows.filter(
            settlementItem =>
                String(settlementItem.order_id) === String(order.id)
        );

        if (orderItems.length !== 1) {
            throw new Error(
                orderItems.length
                    ? "AFFILIATE_SETTLEMENT_ITEM_AMBIGUOUS"
                    : "AFFILIATE_SETTLEMENT_ITEM_NOT_FOUND"
            );
        }

        const item = orderItems[0];

        let orderPayout;
        let itemAmount;

        try {
            orderPayout = decimalToMinorUnits(order.payout);
            itemAmount = decimalToMinorUnits(item.amount);
        } catch {
            throw new Error(
                "AFFILIATE_SETTLEMENT_AMOUNT_INVALID"
            );
        }

        if (
            orderPayout === null ||
            itemAmount === null ||
            orderPayout <= 0n ||
            itemAmount <= 0n
        ) {
            throw new Error(
                "AFFILIATE_SETTLEMENT_AMOUNT_INVALID"
            );
        }

        // Không so sánh Order Gross với Settlement Item Net.

        // =====================================================
        // 10. PREVENT DUPLICATE CONFIRMATION
        // =====================================================

        const [existingRows] = await conn.execute(
            `SELECT id
             FROM affiliate_order_payment_confirmations
             WHERE order_id = ?
               AND status = 'confirmed'
             LIMIT 2
             FOR UPDATE`,
            [order.id]
        );

        if (existingRows.length) {
            throw new Error(
                "AFFILIATE_ORDER_PAYMENT_ALREADY_CONFIRMED"
            );
        }

        // =====================================================
        // 11. CREATE REPORT-BASED CONFIRMATION
        // =====================================================

        const proofReference = `REPORT_PAIR:${adviceId}`;

        const confirmationNote =
            "Xác nhận dựa trên toàn bộ Payment Bill thuộc import đã đối chiếu và Payment Advice tương ứng, kết hợp dữ liệu Order và Attribution đã xác minh.";

        const [insertResult] = await conn.execute(
            `INSERT INTO affiliate_order_payment_confirmations (
                order_id,
                settlement_id,
                payment_status,
                proof_reference,
                confirmation_note,
                confirmed_by,
                confirmed_at,
                status
             ) VALUES (?, ?, ?, ?, ?, ?, NOW(), 'confirmed')`,
            [
                order.id,
                settlement.id,
                order.payment_status,
                proofReference,
                confirmationNote,
                actor
            ]
        );

        // =====================================================
        // 12. COMMIT
        // =====================================================

        await conn.commit();

        return {
            confirmationId: insertResult.insertId,
            orderId: order.id,
            settlementId: settlement.id,
            paymentStatus: order.payment_status,
            proofReference,
            confirmedBy: actor,
            paymentBillImportId: billImportId,
            paymentAdviceImportId: adviceImportId,
            paymentBillRows: billRows.length,
            paymentBillAmount: settlementRawData.billAmount,
            paymentAdviceAmount: settlementRawData.adviceFinalAmount,
            actualPaymentConfirmed: true,
            affiliateCreditsIssued: false
        };

    } catch (error) {
        try {
            await conn.rollback();
        } catch (_) {}

        throw error;

    } finally {
        conn.release();
    }
}


async function getOrderPaymentReview(options = {}) {
    const page = Math.max(1, Number(options.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(options.limit) || 20));
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    if (options.networkCode) {
        conditions.push("n.code = ?");
        params.push(options.networkCode);
    }

    if (options.settlementId) {
        conditions.push("s.id = ?");
        params.push(options.settlementId);
    }

    if (options.userId) {
        conditions.push("c.user_id = ?");
        params.push(options.userId);
    }

    if (options.paymentStatus) {
        conditions.push("LOWER(TRIM(o.payment_status)) = ?");
        params.push(String(options.paymentStatus).trim().toLowerCase());
    }

    if (options.search) {
        conditions.push(`(
            CAST(o.id AS CHAR) LIKE ?
            OR o.external_checkout_id LIKE ?
            OR o.external_sub_order_id LIKE ?
            OR o.product_name LIKE ?
            OR o.sub_id_1 LIKE ?
            OR c.click_code LIKE ?
        )`);

        const keyword = `%${options.search}%`;
        params.push(keyword, keyword, keyword, keyword, keyword, keyword);
    }

    const whereSql = conditions.length
        ? `WHERE ${conditions.join(" AND ")}`
        : "";

    const [rows] = await db.execute(
        `
        SELECT
            o.id AS order_id,
            o.network_id,
            n.code AS network_code,
            o.external_checkout_id,
            o.external_sub_order_id,
            o.product_name,
            o.product_external_id,
            o.order_status,
            o.payment_status,
            o.payment_advice_id,
            o.payment_bill_period,
            o.currency,
            o.payout,
            o.adjustment,
            o.validity,
            o.returned_time,

            o.sub_id_1,
            o.sub_id_2,
            o.sub_id_3,
            o.sub_id_4,

            c.id AS click_id,
            c.user_id,
            c.click_code,
            c.product_id AS click_product_id,
            c.network_id AS click_network_id,

            s.id AS settlement_id,
            s.status AS settlement_status,
            s.currency AS settlement_currency,
            s.source_payment_status,
            s.raw_data AS settlement_raw_data,

            bill.bill_row_count,
            bill.bill_matched_count,
            bill.bill_amount,
            bill.bill_currency,
            bill.bill_payment_status,
            bill.bill_period,

            advice.advice_row_count,
            advice.advice_matched_count,
            advice.advice_payment_status,
            advice.invoice_status,
            advice.final_amount,
            advice.payment_period,
            advice.advice_currency,

            item.item_count,
            item.item_matched_count,
            item.item_amount,
            item.item_currency,

            pc_rollup.confirmation_count,
            pc.id AS confirmation_id,
            pc.proof_reference,
            pc.confirmation_note,
            pc.confirmed_by,
            pc.confirmed_at

        FROM affiliate_orders o

        JOIN affiliate_networks n
            ON n.id = o.network_id

        LEFT JOIN affiliate_clicks c
            ON c.click_code COLLATE utf8mb4_unicode_ci
             = o.sub_id_1 COLLATE utf8mb4_unicode_ci

        LEFT JOIN affiliate_settlements s
            ON s.network_id = o.network_id
           AND s.payment_advice_id COLLATE utf8mb4_unicode_ci
             = o.payment_advice_id COLLATE utf8mb4_unicode_ci

        LEFT JOIN (
            SELECT
                r.import_id,
                r.payment_advice_id,
                COUNT(*) AS bill_row_count,
                SUM(
                    CASE WHEN r.reconciliation_status = 'matched'
                    THEN 1 ELSE 0 END
                ) AS bill_matched_count,
                SUM(r.approved_commission) AS bill_amount,
                MIN(UPPER(TRIM(r.currency))) AS bill_currency,
                MAX(UPPER(TRIM(r.payment_status))) AS bill_payment_status,
                MIN(r.payment_bill_period) AS bill_period
            FROM affiliate_settlement_import_rows r
            GROUP BY r.import_id, r.payment_advice_id
        ) bill
            ON bill.import_id = CAST(
                JSON_UNQUOTE(
                    JSON_EXTRACT(s.raw_data, '$.paymentBillImportId')
                ) AS UNSIGNED
            )
           AND bill.payment_advice_id COLLATE utf8mb4_unicode_ci
             = o.payment_advice_id COLLATE utf8mb4_unicode_ci

        LEFT JOIN (
            SELECT
                r.import_id,
                r.payment_advice_id,
                COUNT(*) AS advice_row_count,
                SUM(
                    CASE WHEN r.reconciliation_status = 'matched'
                    THEN 1 ELSE 0 END
                ) AS advice_matched_count,
                MAX(UPPER(TRIM(r.payment_status))) AS advice_payment_status,
                MAX(r.invoice_status) AS invoice_status,
                MAX(r.final_amount) AS final_amount,
                MAX(r.payment_period) AS payment_period,
                MIN(UPPER(TRIM(r.currency))) AS advice_currency
            FROM affiliate_settlement_import_rows r
            GROUP BY r.import_id, r.payment_advice_id
        ) advice
            ON advice.import_id = CAST(
                JSON_UNQUOTE(
                    JSON_EXTRACT(s.raw_data, '$.paymentAdviceImportId')
                ) AS UNSIGNED
            )
           AND advice.payment_advice_id COLLATE utf8mb4_unicode_ci
             = o.payment_advice_id COLLATE utf8mb4_unicode_ci

        LEFT JOIN (
            SELECT
            si.settlement_id,
            si.order_id,
            COUNT(*) AS item_count,
            MAX(si.id) AS settlement_item_id,
                SUM(
                    CASE WHEN si.reconciliation_status = 'matched'
                    THEN 1 ELSE 0 END
                ) AS item_matched_count,
                SUM(si.amount) AS item_amount,
                MIN(UPPER(TRIM(si.currency))) AS item_currency
            FROM affiliate_settlement_items si
            GROUP BY si.settlement_id, si.order_id
        ) item
            ON item.settlement_id = s.id
           AND item.order_id = o.id

        LEFT JOIN (
            SELECT
                order_id,
                COUNT(*) AS confirmation_count,
                MAX(id) AS latest_confirmation_id
            FROM affiliate_order_payment_confirmations
            WHERE status = 'confirmed'
            GROUP BY order_id
        ) pc_rollup
            ON pc_rollup.order_id = o.id

        LEFT JOIN affiliate_order_payment_confirmations pc
            ON pc.id = pc_rollup.latest_confirmation_id

        ${whereSql}

        ORDER BY o.id DESC
        `,
        params
    );

    const normalizeText = value =>
        String(value ?? "").trim();

    const normalizePeriod = value =>
        normalizeText(value)
            .toLowerCase()
            .replace(/[\s~\-]/g, "");

    const isPaid = value => {
        const status = normalizeText(value).toLowerCase();

        return [
            "paid",
            "completed",
            "payment completed",
            "payment_success"
        ].includes(status);
    };

    const parseRawData = value => {
        if (!value) return {};

        if (typeof value === "object") {
            return value;
        }

        try {
            return JSON.parse(value);
        } catch {
            return {};
        }
    };

    const allItems = rows.map(row => {
        const reasons = [];
        const rawData = parseRawData(row.settlement_raw_data);

        // 1. Xác minh Attribution bằng Click thực tế.
        const clickCode = normalizeText(row.sub_id_1);
        const expectedUserId = normalizeText(row.sub_id_3)
            .replace(/^u/i, "")
            .trim();

        const actualUserId = normalizeText(row.user_id);

        const expectedProductId = normalizeText(row.sub_id_4)
            .replace(/^p/i, "");

        const clickFound = Boolean(
            clickCode &&
            row.click_id &&
            normalizeText(row.click_code) === clickCode
        );

        const userMatched = Boolean(
            clickFound &&
            /^\d+$/.test(expectedUserId) &&
            actualUserId === expectedUserId
        );

        const productMatched = Boolean(
            clickFound &&
            expectedProductId &&
            normalizeText(row.click_product_id) === expectedProductId
        );

        const networkMatched = Boolean(
            clickFound &&
            String(row.click_network_id) === String(row.network_id)
        );

        const attributionVerified =
            clickFound &&
            userMatched &&
            productMatched &&
            networkMatched;

        if (!clickFound) {
            reasons.push("CLICK_NOT_FOUND");
        } else if (!attributionVerified) {
            reasons.push("USER_ATTRIBUTION_INVALID");
        }

        // 2. Kiểm tra Order hợp lệ.
        const validity = normalizeText(row.validity).toLowerCase();
        const orderStatus = normalizeText(row.order_status).toLowerCase();

        if (
            validity !== "valid" ||
            row.returned_time ||
            [
                "cancelled",
                "canceled",
                "returned",
                "refunded",
                "rejected",
                "invalid"
            ].includes(orderStatus)
        ) {
            reasons.push("ORDER_NOT_VALID");
        }


        // 3. Xác minh đúng Settlement và đúng Report Pair.
        const expectedBillImportId = rawData.paymentBillImportId;
        const expectedAdviceImportId = rawData.paymentAdviceImportId;

        const reportPairChecks = {
            settlementExists: Boolean(row.settlement_id),

            reconciliationTypeValid:
                rawData.reconciliationType === "report_level",

            sourceReportPairMatched:
                rawData.reportPairMatched === true,

            billImportIdExists: Boolean(expectedBillImportId),

            adviceImportIdExists: Boolean(expectedAdviceImportId),

            importIdsDistinct: Boolean(
                expectedBillImportId &&
                expectedAdviceImportId &&
                String(expectedBillImportId) !== String(expectedAdviceImportId)
            ),

            billRowsValid:
                Number(rawData.paymentBillRows) > 0 &&
                Number(row.bill_row_count) === Number(rawData.paymentBillRows),

            adviceRowsValid:
                Number(row.advice_row_count) === 1,

            billRowsMatched:
                Number(row.bill_matched_count) === Number(row.bill_row_count),

            adviceRowMatched:
                Number(row.advice_matched_count) === 1,

            billAmountValid: false,
            adviceAmountValid: false,
            periodsMatched: false
        };

        try {
            reportPairChecks.billAmountValid =
                row.bill_amount !== null &&
                row.bill_amount !== undefined &&
                rawData.billAmount !== null &&
                rawData.billAmount !== undefined &&
                decimalToMinorUnits(row.bill_amount) ===
                    decimalToMinorUnits(rawData.billAmount);
        } catch (error) {
            reportPairChecks.billAmountValid = false;
        }

        try {
            reportPairChecks.adviceAmountValid =
                row.final_amount !== null &&
                row.final_amount !== undefined &&
                rawData.adviceFinalAmount !== null &&
                rawData.adviceFinalAmount !== undefined &&
                decimalToMinorUnits(row.final_amount) ===
                    decimalToMinorUnits(rawData.adviceFinalAmount);
        } catch (error) {
            reportPairChecks.adviceAmountValid = false;
        }

        reportPairChecks.periodsMatched = Boolean(
            normalizePeriod(row.bill_period) &&
            normalizePeriod(row.payment_period) &&
            normalizePeriod(row.bill_period) ===
                normalizePeriod(row.payment_period)
        );

        const reportPairMatched = Object.values(reportPairChecks)
            .every(Boolean);

        if (!reportPairMatched) {
            console.error(
                "[AFFILIATE_REPORT_PAIR_MISMATCH]",
                {
                    orderId: row.order_id,
                    paymentAdviceId: row.payment_advice_id,
                    checks: reportPairChecks,
                    rawData: {
                        paymentBillImportId: rawData.paymentBillImportId,
                        paymentAdviceImportId: rawData.paymentAdviceImportId,
                        paymentBillRows: rawData.paymentBillRows,
                        billAmount: rawData.billAmount,
                        adviceFinalAmount: rawData.adviceFinalAmount,
                        reportPairMatched: rawData.reportPairMatched
                    },
                    actual: {
                        billRowCount: row.bill_row_count,
                        billMatchedCount: row.bill_matched_count,
                        adviceRowCount: row.advice_row_count,
                        adviceMatchedCount: row.advice_matched_count,
                        billAmount: row.bill_amount,
                        finalAmount: row.final_amount,
                        billPeriod: row.bill_period,
                        paymentPeriod: row.payment_period
                    }
                }
            );

            reasons.push("PAYMENT_REPORT_PAIR_NOT_MATCHED");
        }


        // 4. Kiểm tra Settlement Item chính xác của Order.
        const settlementItemMatched = Boolean(
            Number(row.item_count) === 1 &&
            Number(row.item_matched_count) === 1 &&
            String(row.item_currency || "").toUpperCase() === "VND" &&
            row.item_amount !== null &&
            decimalToMinorUnits(row.item_amount) > 0n
        );

        if (!settlementItemMatched) {
            reasons.push("SETTLEMENT_ITEM_NOT_MATCHED");
        }

        // 5. Kiểm tra số tiền Conversion và Bill.
        // Bill Gross được kiểm tra ở cấp Payment Advice,
        // không so sánh trực tiếp với payout của từng Order.
        if (
            !row.payment_advice_id ||
            row.bill_amount === null ||
            Number(row.bill_row_count) < 1
        ) {
            reasons.push("PAYMENT_BILL_MISSING");
        }

        // 6. Kiểm tra Currency.
        if (
            normalizeText(row.currency).toUpperCase() !== "VND" ||
            normalizeText(row.bill_currency).toUpperCase() !== "VND" ||
            (
                normalizeText(row.advice_currency) !== "" &&
                normalizeText(row.advice_currency).toUpperCase() !== "VND"
            ) ||
            normalizeText(row.settlement_currency).toUpperCase() !== "VND" ||
            normalizeText(row.item_currency).toUpperCase() !== "VND"
        ) {
            reasons.push("CURRENCY_INVALID");
        }
        // 7. Kiểm tra trạng thái thanh toán.
        const paid =
            isPaid(row.payment_status) &&
            isPaid(row.bill_payment_status) &&
            isPaid(row.advice_payment_status) &&
            isPaid(row.source_payment_status);

        if (!paid) {
            reasons.push("PAYMENT_NOT_PAID");
        }

        const uniqueReasons = [...new Set(reasons)];

        const hasDataError = uniqueReasons.some(
            reason => reason !== "PAYMENT_NOT_PAID"
        );

        const result = hasDataError
            ? "failed"
            : paid
                ? "passed"
                : "pending";

        return {
            orderId: row.order_id,
            networkCode: row.network_code,
            userId: userMatched ? Number(row.user_id) : null,

            externalCheckoutId: row.external_checkout_id,
            externalSubOrderId: row.external_sub_order_id,
            productName: row.product_name,

            paymentAdviceId: row.payment_advice_id,
            paymentStatus: row.payment_status,

            // Payout Gross từ Conversion Order.
            payout: row.payout,

            // Thuế/khấu trừ: chưa có nguồn dữ liệu riêng.
            taxAmount: row.adjustment,

            // Net được phân bổ chính xác cho Order.
            allocatedNetAmount: row.item_amount,

            // Tổng Net của Payment Advice.
            adviceFinalAmount: row.final_amount,

            // ID dùng để đối chiếu Settlement Item.
            settlementItemId: row.settlement_item_id,

            currency: row.currency,

            orderValidity: row.validity,

            attributionStatus: attributionVerified
                ? "verified"
                : "invalid",

            settlementId: row.settlement_id,
            settlementStatus: row.settlement_status,

            clickCode,
            clickMatched: clickFound && networkMatched,
            userMatched,
            productMatched,

            result,
            reasons: uniqueReasons,

            paymentConfirmation: row.confirmation_id
                ? {
                    id: row.confirmation_id,
                    proofReference: row.proof_reference,
                    confirmationNote: row.confirmation_note,
                    confirmedBy: row.confirmed_by,
                    confirmedAt: row.confirmed_at
                }
                : null
        };
    });

    const filteredItems = allItems.filter(item => {
        if (options.result && item.result !== options.result) {
            return false;
        }

        if (options.reason && !item.reasons.includes(options.reason)) {
            return false;
        }

        return true;
    });

    const total = filteredItems.length;
    const items = filteredItems.slice(offset, offset + limit);

    return {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        summary: {
            total,
            passed: filteredItems.filter(item => item.result === "passed").length,
            failed: filteredItems.filter(item => item.result === "failed").length,
            pending: filteredItems.filter(item => item.result === "pending").length
        },
        items
    };
}


module.exports = {
    detectReportType,
    previewSettlementReport,
    importSettlementReport,
    reconcileSettlementImports,
    reconcileSettlementOrders,
    confirmSettlement,
    rejectSettlement,
    confirmOrderPayment,
    getOrderPaymentReview,
    getSettlementOrders,
    getSettlementOrderItems,
    getUnlinkedSettlementOrders,
    getSettlementOrderStatistics,
    getSettlements,
    getSettlementDetail
};