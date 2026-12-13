
"use strict";

const express = require("express");
const service = require("../services/tools.right-sidebar.service");

const router = express.Router();

// Các khu vực dùng chung cấu hình quảng cáo Countdown.
const SHARED_CONFIG_MAP = {
    marketplace: "countdown",
    docs: "countdown",
    "search-bot": "countdown"
};

router.get("/:toolId", async (req, res) => {
    try {
        const toolId = String(req.params.toolId || "").trim();

        if (!/^[a-zA-Z0-9 _.-]{1,120}$/.test(toolId)) {
            return res.status(400).json({
                success: false,
                code: "INVALID_TOOL_ID"
            });
        }

        // Nếu thuộc khu vực dùng chung thì lấy cấu hình Countdown.
        // Các công cụ khác vẫn sử dụng cấu hình riêng.
        const configToolId =
            SHARED_CONFIG_MAP[toolId.toLowerCase()] || toolId;

        const data = await service.getPublicConfig(configToolId);

        res.set(
            "Cache-Control",
            "public, max-age=30, stale-while-revalidate=60"
        );

        return res.json({
            success: true,
            data
        });
    } catch (error) {
        console.error("[RIGHT SIDEBAR PUBLIC ERROR]", error);

        return res.status(500).json({
            success: false,
            code: "RIGHT_SIDEBAR_LOAD_FAILED"
        });
    }
});

module.exports = router;
