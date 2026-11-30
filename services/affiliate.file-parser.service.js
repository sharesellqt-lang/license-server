
const XLSX = require("xlsx");
const crypto = require("crypto");
const path = require("path");

const MAX_IMPORT_ROWS = 5000;
const MAX_IMPORT_COLUMNS = 100;
const MAX_SHEETS = 5;

const FILE_SIGNATURES = {
  XLS: Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])
};

class AffiliateFileParserError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AffiliateFileParserError";
    this.code = code;
  }
}

function normalizeHeader(value) {
  return String(value == null ? "" : value)
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function cleanCellValue(value) {
  if (value == null) return "";

  if (value instanceof Date) {
    return value.toISOString();
  }

  return String(value).trim();
}

function isEmptyRow(row) {
  return !Array.isArray(row) ||
    row.every((value) => cleanCellValue(value) === "");
}

function getFileType(file) {
  const ext = path.extname(file.originalname || "").toLowerCase();

  if (![".csv", ".xls", ".xlsx"].includes(ext)) {
    throw new AffiliateFileParserError(
      "AFFILIATE_INVALID_FILE_TYPE",
      "Chỉ chấp nhận file CSV, XLS hoặc XLSX."
    );
  }

  return ext.slice(1);
}

function validateFileSignature(buffer, fileType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AffiliateFileParserError(
      "AFFILIATE_EMPTY_FILE",
      "File báo cáo không có dữ liệu."
    );
  }

  const isZip = buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4B &&
    [0x03, 0x05, 0x07].includes(buffer[2]) &&
    [0x04, 0x06, 0x08].includes(buffer[3]);

  const isXls = buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(FILE_SIGNATURES.XLS);

  if (fileType === "xlsx" && !isZip) {
    throw new AffiliateFileParserError(
      "AFFILIATE_INVALID_XLSX",
      "Nội dung file không đúng định dạng XLSX."
    );
  }

  if (fileType === "xls" && !isXls) {
    throw new AffiliateFileParserError(
      "AFFILIATE_INVALID_XLS",
      "Nội dung file không đúng định dạng XLS."
    );
  }

  if (fileType === "csv") {
    if (isZip || isXls || buffer.includes(0)) {
      throw new AffiliateFileParserError(
        "AFFILIATE_INVALID_CSV",
        "Nội dung file không đúng định dạng CSV hoặc không được hỗ trợ."
      );
    }
  }
}

function getWorksheet(workbook, requestedSheetName) {
  const sheetNames = workbook.SheetNames || [];

  if (!sheetNames.length) {
    throw new AffiliateFileParserError(
      "AFFILIATE_EMPTY_WORKBOOK",
      "File không chứa worksheet dữ liệu."
    );
  }

  if (sheetNames.length > MAX_SHEETS) {
    throw new AffiliateFileParserError(
      "AFFILIATE_TOO_MANY_SHEETS",
      `File vượt quá giới hạn ${MAX_SHEETS} worksheet.`
    );
  }

  if (requestedSheetName) {
    if (!sheetNames.includes(requestedSheetName)) {
      throw new AffiliateFileParserError(
        "AFFILIATE_SHEET_NOT_FOUND",
        "Không tìm thấy worksheet được yêu cầu."
      );
    }

    return {
      name: requestedSheetName,
      worksheet: workbook.Sheets[requestedSheetName]
    };
  }

  for (const name of sheetNames) {
    const worksheet = workbook.Sheets[name];

    if (worksheet && worksheet["!ref"]) {
      return { name, worksheet };
    }
  }

  throw new AffiliateFileParserError(
    "AFFILIATE_EMPTY_WORKSHEET",
    "Không tìm thấy worksheet có dữ liệu."
  );
}

function getWorksheetRange(worksheet) {
  const ref = worksheet["!fullref"] || worksheet["!ref"];

  if (!ref) {
    throw new AffiliateFileParserError(
      "AFFILIATE_EMPTY_WORKSHEET",
      "Worksheet không có dữ liệu."
    );
  }

  let range;

  try {
    range = XLSX.utils.decode_range(ref);
  } catch (error) {
    throw new AffiliateFileParserError(
      "AFFILIATE_INVALID_WORKSHEET",
      "Không thể đọc cấu trúc worksheet."
    );
  }

  const rowCount = range.e.r - range.s.r + 1;
  const columnCount = range.e.c - range.s.c + 1;

  if (rowCount > MAX_IMPORT_ROWS + 20) {
    throw new AffiliateFileParserError(
      "AFFILIATE_TOO_MANY_ROWS",
      `File vượt quá giới hạn ${MAX_IMPORT_ROWS} dòng dữ liệu.`
    );
  }

  if (columnCount > MAX_IMPORT_COLUMNS) {
    throw new AffiliateFileParserError(
      "AFFILIATE_TOO_MANY_COLUMNS",
      `File vượt quá giới hạn ${MAX_IMPORT_COLUMNS} cột.`
    );
  }

  return range;
}

function buildRows(matrix, options = {}) {
  const requestedHeaderRow = options.headerRowIndex;

  let headerIndex = Number.isInteger(requestedHeaderRow)
    ? requestedHeaderRow
    : matrix.findIndex((row) => !isEmptyRow(row));

  if (headerIndex < 0 || headerIndex >= matrix.length) {
    throw new AffiliateFileParserError(
      "AFFILIATE_HEADER_NOT_FOUND",
      "Không tìm thấy dòng tiêu đề của báo cáo."
    );
  }

  if (isEmptyRow(matrix[headerIndex])) {
    throw new AffiliateFileParserError(
      "AFFILIATE_EMPTY_HEADER",
      "Dòng tiêu đề không có dữ liệu."
    );
  }

  const originalHeaders = matrix[headerIndex].map(cleanCellValue);
  const headers = [];
  const normalizedHeaders = new Set();

  for (let index = 0; index < originalHeaders.length; index++) {
    const original = originalHeaders[index];
    const normalized = normalizeHeader(original);

    if (!original) continue;

    if (!normalized) {
      throw new AffiliateFileParserError(
        "AFFILIATE_INVALID_HEADER",
        `Tên cột tại vị trí ${index + 1} không hợp lệ.`
      );
    }

    if (normalizedHeaders.has(normalized)) {
      throw new AffiliateFileParserError(
        "AFFILIATE_DUPLICATE_HEADER",
        `File có header trùng sau chuẩn hóa: "${original}".`
      );
    }

    normalizedHeaders.add(normalized);
    headers.push({
      index,
      original,
      normalized
    });
  }

  if (!headers.length) {
    throw new AffiliateFileParserError(
      "AFFILIATE_HEADER_NOT_FOUND",
      "Không tìm thấy tên cột hợp lệ."
    );
  }

  const rows = [];

  for (let index = headerIndex + 1; index < matrix.length; index++) {
    const sourceRow = matrix[index];

    if (isEmptyRow(sourceRow)) continue;

    const row = {
      __rowNumber: index + 1
    };

    for (const header of headers) {
      row[header.original] = cleanCellValue(
        sourceRow[header.index]
      );
    }

    rows.push(row);

    if (rows.length > MAX_IMPORT_ROWS) {
      throw new AffiliateFileParserError(
        "AFFILIATE_TOO_MANY_ROWS",
        `File vượt quá giới hạn ${MAX_IMPORT_ROWS} dòng dữ liệu.`
      );
    }
  }

  return {
    headers: headers.map((header) => header.original),
    normalizedHeaders: headers.map((header) => header.normalized),
    rows,
    headerRowNumber: headerIndex + 1
  };
}

function parseAffiliateReportFile(file, options = {}) {
  if (!file || !file.buffer) {
    throw new AffiliateFileParserError(
      "AFFILIATE_FILE_REQUIRED",
      "Không nhận được nội dung file báo cáo."
    );
  }

  const fileType = getFileType(file);
  const buffer = file.buffer;

  validateFileSignature(buffer, fileType);

  let workbook;

  try {
    workbook = XLSX.read(buffer, {
      type: "buffer",
      cellDates: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      bookVBA: false,
      bookFiles: false,
      dense: false,
      sheetRows: MAX_IMPORT_ROWS + 22
    });
  } catch (error) {
    throw new AffiliateFileParserError(
      "AFFILIATE_FILE_PARSE_FAILED",
      "Không thể đọc file. Vui lòng kiểm tra lại file CSV/XLS/XLSX."
    );
  }

  const selected = getWorksheet(workbook, options.sheetName);
  const range = getWorksheetRange(selected.worksheet);

  if (range.e.r - range.s.r + 1 > MAX_IMPORT_ROWS + 20) {
    throw new AffiliateFileParserError(
      "AFFILIATE_TOO_MANY_ROWS",
      `File vượt quá giới hạn ${MAX_IMPORT_ROWS} dòng dữ liệu.`
    );
  }

  const matrix = XLSX.utils.sheet_to_json(selected.worksheet, {
    header: 1,
    defval: "",
    raw: false,
    blankrows: false
  });

  const parsed = buildRows(matrix, options);

  return {
    fileName: path.basename(file.originalname || "report"),
    fileType,
    fileSize: buffer.length,
    fileHash: crypto.createHash("sha256").update(buffer).digest("hex"),
    sheetName: selected.name,
    totalRows: parsed.rows.length,
    headerRowNumber: parsed.headerRowNumber,
    headers: parsed.headers,
    normalizedHeaders: parsed.normalizedHeaders,
    rows: parsed.rows
  };
}

module.exports = {
  parseAffiliateReportFile,
  normalizeHeader,
  AffiliateFileParserError,
  MAX_IMPORT_ROWS,
  MAX_IMPORT_COLUMNS,
  MAX_SHEETS
};
