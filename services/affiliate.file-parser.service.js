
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

function hasTimeFormat(format) {
  const value = String(format || "");

  // Excel có thể biểu diễn thời gian bằng [h], [m], [s].
  if (/\[(?:h+|m+|s+)\]/i.test(value)) return true;

  // Loại bỏ phần text literal và mã locale trước khi kiểm tra.
  const normalized = value
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "");

  return /h|s|am\/pm|a\/p/i.test(normalized);
}

function getDatePrecision(value, cell = null) {
    // Excel date cell: dựa vào number format của ô.
    if (cell?.t === "d" || value instanceof Date) {
        return hasTimeFormat(cell?.z)
            ? "datetime"
            : "date_only";
    }

    // CSV hoặc dữ liệu ngày dạng chuỗi.
    const raw = String(value ?? "").trim();

    if (!raw) return "unknown";

    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        return "date_only";
    }

    if (
        /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i.test(raw)
    ) {
        return "datetime";
    }

    return "unknown";
}
function formatDateValue(value, includeTime) {
  const pad = (number) => String(number).padStart(2, "0");

  const date = [
    value.getFullYear(),
    pad(value.getMonth() + 1),
    pad(value.getDate())
  ].join("-");

  if (!includeTime) return date;

  return `${date} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
}

function cleanCellValue(value, cell = null) {
  if (value == null) return "";

  // Ưu tiên giá trị Date gốc của Excel, tránh chuyển sang UTC bằng toISOString().
  const dateValue = cell?.t === "d" && cell.v instanceof Date
    ? cell.v
    : value;

  if (dateValue instanceof Date) {
    return formatDateValue(
      dateValue,
      hasTimeFormat(cell?.z)
    );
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


function buildRows(matrix, options = {}, worksheet = null, range = null) {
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
    headers.push({ index, original, normalized });
  }

  if (!headers.length) {
    throw new AffiliateFileParserError(
      "AFFILIATE_HEADER_NOT_FOUND",
      "Không tìm thấy tên cột hợp lệ."
    );
  }

  const conversionTimeHeader = headers.find((header) =>
    header.normalized === "conversion_time"
  );

  const rows = [];

  for (let index = headerIndex + 1; index < matrix.length; index++) {
    const sourceRow = matrix[index];

    if (isEmptyRow(sourceRow)) continue;

    const row = {
      __rowNumber: (range?.s.r || 0) + index + 1
    };

    for (const header of headers) {
      const cellAddress = XLSX.utils.encode_cell({
        r: (range?.s.r || 0) + index,
        c: (range?.s.c || 0) + header.index
      });

      const cell = worksheet?.[cellAddress] || null;

      row[header.original] = cleanCellValue(
        sourceRow[header.index],
        cell
      );
    }

    // Giữ lại độ chính xác gốc của Conversion Time từ Excel.
    if (conversionTimeHeader) {
      const cellAddress = XLSX.utils.encode_cell({
        r: (range?.s.r || 0) + index,
        c: (range?.s.c || 0) + conversionTimeHeader.index
      });

      const cell = worksheet?.[cellAddress] || null;
      const rawValue = cell?.v;

      let precision = "unknown";

      if (rawValue instanceof Date) {
        precision = hasTimeFormat(cell?.z)
          ? "datetime"
          : "date_only";
      } else if (typeof rawValue === "number" && cell?.t === "n") {
        // Excel lưu ngày giờ dưới dạng serial number.
        // Phần thập phân biểu diễn thời gian trong ngày.
        const fractionalDay = rawValue - Math.floor(rawValue);

        precision = fractionalDay > 0
          ? "datetime"
          : "date_only";
      } else {
        const value = String(
          row[conversionTimeHeader.original] ?? ""
        ).trim();

        if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          precision = "date_only";
        } else if (
          /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2})?$/.test(value)
        ) {
          precision = "datetime";
        }
      }

      row.__conversionTimePrecision = precision;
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
    headerRowNumber: (range?.s.r || 0) + headerIndex + 1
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
    blankrows: true
});

  const parsed = buildRows(
  matrix,
  options,
  selected.worksheet,
  range
);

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
