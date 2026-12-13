
"use strict";

const express = require("express");
const service = require("../services/tools.right-sidebar.service");

const router = express.Router();

/* =========================================================
   RIGHT SIDEBAR CONFIGURATION
========================================================= */

// Cấu hình mặc định cho tất cả công cụ thông thường.
const DEFAULT_CONFIG_TOOL_ID = "tools";

// Các nhóm sử dụng cấu hình độc lập.
const CONFIG_MAP = {
    "search-bot": "search-bot",
    marketplace: "marketplace",
    docs: "docs",
    affiliate: "affiliate"
};

router.get("/:toolId", async (req, res) => {
    try {
        const toolId = String(
            req.params.toolId || ""
        ).trim().toLowerCase();

        if (!/^[a-zA-Z0-9 _.-]{1,120}$/.test(toolId)) {
            return res.status(400).json({
                success: false,
                code: "INVALID_TOOL_ID"
            });
        }

        // Nhóm đặc biệt dùng cấu hình riêng.
        // Các công cụ còn lại dùng cấu hình Tools mặc định.
        const configToolId =
            CONFIG_MAP[toolId] || DEFAULT_CONFIG_TOOL_ID;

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
