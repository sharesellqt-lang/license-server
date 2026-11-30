
const multer = require("multer");
const path = require("path");

const MAX_FILE_SIZE = 10 * 1024 * 1024;

const ALLOWED_EXTENSIONS = new Set([".csv", ".xls", ".xlsx"]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 1,
    fields: 10,
    parts: 12
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();

    if (!ALLOWED_EXTENSIONS.has(ext)) {
      const error = new Error("Chỉ chấp nhận file CSV, XLS hoặc XLSX.");
      error.code = "AFFILIATE_INVALID_FILE_TYPE";
      return cb(error);
    }

    cb(null, true);
  }
});

function uploadAffiliateReport(req, res, next) {
  upload.single("file")(req, res, (error) => {
    if (!error) {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          code: "AFFILIATE_FILE_REQUIRED",
          message: "Vui lòng chọn file báo cáo."
        });
      }

      return next();
    }

    let status = 400;
    let code = error.code || "AFFILIATE_UPLOAD_ERROR";
    let message = error.message || "Không thể tải file báo cáo.";

    if (error instanceof multer.MulterError) {
      switch (error.code) {
        case "LIMIT_FILE_SIZE":
          code = "AFFILIATE_FILE_TOO_LARGE";
          message = "File báo cáo không được vượt quá 10 MB.";
          break;

        case "LIMIT_FILE_COUNT":
        case "LIMIT_UNEXPECTED_FILE":
          code = "AFFILIATE_INVALID_FILE_COUNT";
          message = 'Chỉ được tải lên một file với tên trường "file".';
          break;

        default:
          code = "AFFILIATE_UPLOAD_LIMIT";
          message = "File tải lên không đáp ứng giới hạn cho phép.";
      }
    }

    return res.status(status).json({
      success: false,
      code,
      message
    });
  });
}

module.exports = {
  uploadAffiliateReport,
  MAX_FILE_SIZE
};
