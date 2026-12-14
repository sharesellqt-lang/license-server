
"use strict";

const authMiddleware = require("./auth");

/*
 * TOOLS HUB — OPTIONAL AUTH
 *
 * Không có Authorization:
 *   -> Guest, tiếp tục xử lý.
 *
 * Có Authorization:
 *   -> Chạy strict auth middleware.
 *   -> Token sai hoặc hết hạn: trả về 401.
 *   -> Token hợp lệ: req.user được xác minh từ Database.
 */

function optionalAuth(req, res, next) {
    const authorization = req.headers.authorization;

    if (!authorization) {
        req.user = null;
        return next();
    }

    return authMiddleware(req, res, next);
}

module.exports = optionalAuth;
