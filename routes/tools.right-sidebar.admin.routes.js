"use strict";

const express = require("express");
const auth = require("../middleware/auth");
const service = require("../services/tools.right-sidebar.service");

const router = express.Router();
router.use(auth);

function requireAdmin(req, res, next) {
    if (req.user?.isAdmin !== true) {
        return res.status(403).json({ success: false, code: "ADMIN_REQUIRED", message: "Bạn không có quyền quản trị." });
    }
    next();
}

function handleError(res, error) {
    const code = error?.code || error?.message || "RIGHT_SIDEBAR_ERROR";
    const statusMap = {
        INVALID_CONFIG: 400,
        INVALID_TOOLS_CONFIG: 400,
        INVALID_TOOL_CONFIG: 400,
        INVALID_BLOCK: 400,
        INVALID_SHARED_LIBRARY: 400,
        INVALID_SHARED_BLOCK: 400,
        INVALID_SHARED_ASSIGNMENT: 400,
        TOO_MANY_BLOCKS: 400,
        BLOCK_HTML_TOO_LARGE: 413,
        CONFIG_TOO_LARGE: 413,
        CONFIG_VERSION_CONFLICT: 409
    };
    const status = statusMap[code] || 500;
    if (status === 500) console.error("[RIGHT SIDEBAR ADMIN ERROR]", error);
    return res.status(status).json({ success: false, code, message: status === 500 ? "Đã xảy ra lỗi hệ thống" : code });
}

router.get("/", requireAdmin, async (req, res) => {
    try {
        const result = await service.getStoredConfig();
        return res.json({ success: true, data: result });
    } catch (error) { return handleError(res, error); }
});

router.put("/", requireAdmin, async (req, res) => {
    try {
        const config = req.body?.config;
        const result = await service.saveConfig(config, req.user.id, req.body?.expectedVersion);
        return res.json({ success: true, message: "RIGHT_SIDEBAR_SAVED", data: result });
    } catch (error) { return handleError(res, error); }
});

module.exports = router;
