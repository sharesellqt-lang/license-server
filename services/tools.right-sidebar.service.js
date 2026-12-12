
"use strict";

const db = require("../db");

const DEFAULT_CONFIG = {
    enabled: true,
    published: true,
    tools: {},
    workspaceEffect: {
        enabled: false,
        scope: "workspace"
    },
    scheduler: {
        timezone: "Asia/Ho_Chi_Minh"
    }
};

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const DEFAULT_TZ = "Asia/Ho_Chi_Minh";

function parseConfig(raw) {
    if (!raw) return structuredClone(DEFAULT_CONFIG);

    try {
        const parsed = typeof raw === "string"
            ? JSON.parse(raw)
            : raw;

        if (
            !parsed ||
            typeof parsed !== "object" ||
            Array.isArray(parsed)
        ) {
            throw Object.assign(
                new Error("INVALID_CONFIG"),
                { code: "INVALID_CONFIG" }
            );
        }

        return parsed;
    } catch (error) {
        if (error.code) throw error;

        throw Object.assign(
            new Error("INVALID_STORED_CONFIG"),
            { code: "INVALID_STORED_CONFIG" }
        );
    }
}

function validateConfig(config) {
    if (
        !config ||
        typeof config !== "object" ||
        Array.isArray(config)
    ) {
        throw Object.assign(
            new Error("INVALID_CONFIG"),
            { code: "INVALID_CONFIG" }
        );
    }

    if (
        !config.tools ||
        typeof config.tools !== "object" ||
        Array.isArray(config.tools)
    ) {
        throw Object.assign(
            new Error("INVALID_TOOLS_CONFIG"),
            { code: "INVALID_TOOLS_CONFIG" }
        );
    }

    const serialized = JSON.stringify(config);

    if (
        Buffer.byteLength(serialized, "utf8") >
        MAX_CONFIG_BYTES
    ) {
        throw Object.assign(
            new Error("CONFIG_TOO_LARGE"),
            { code: "CONFIG_TOO_LARGE" }
        );
    }

    for (const [toolId, toolConfig] of Object.entries(config.tools)) {
        if (
            !/^[a-zA-Z0-9 _.-]{1,120}$/.test(toolId) ||
            !toolConfig ||
            typeof toolConfig !== "object" ||
            Array.isArray(toolConfig)
        ) {
            throw Object.assign(
                new Error("INVALID_TOOL_CONFIG"),
                { code: "INVALID_TOOL_CONFIG" }
            );
        }

        const blocks = Array.isArray(toolConfig.blocks)
            ? toolConfig.blocks
            : (
                Array.isArray(toolConfig.items)
                    ? toolConfig.items
                    : []
            );

        if (blocks.length > 100) {
            throw Object.assign(
                new Error("TOO_MANY_BLOCKS"),
                { code: "TOO_MANY_BLOCKS" }
            );
        }

        for (const block of blocks) {
            if (
                !block ||
                typeof block !== "object" ||
                Array.isArray(block)
            ) {
                throw Object.assign(
                    new Error("INVALID_BLOCK"),
                    { code: "INVALID_BLOCK" }
                );
            }

            if (
                block.html &&
                Buffer.byteLength(String(block.html), "utf8") >
                256 * 1024
            ) {
                throw Object.assign(
                    new Error("BLOCK_HTML_TOO_LARGE"),
                    { code: "BLOCK_HTML_TOO_LARGE" }
                );
            }
        }
    }

    return config;
}

async function getStoredConfig() {
    const [rows] = await db.query(
        `SELECT config_json, version, updated_at
         FROM tools_right_sidebar_config
         WHERE id = 1
         LIMIT 1`
    );

    if (!rows.length) {
        return {
            config: structuredClone(DEFAULT_CONFIG),
            version: 0,
            updatedAt: null
        };
    }

    return {
        config: parseConfig(rows[0].config_json),
        version: Number(rows[0].version || 1),
        updatedAt: rows[0].updated_at || null
    };
}

async function saveConfig(config, adminUserId, expectedVersion) {
    validateConfig(config);

    const connection = await db.getConnection();
    let transactionStarted = false;

    try {
        await connection.beginTransaction();
        transactionStarted = true;

        const [rows] = await connection.query(
            `SELECT version
             FROM tools_right_sidebar_config
             WHERE id = 1
             FOR UPDATE`
        );

        const currentVersion = rows.length
            ? Number(rows[0].version)
            : 0;

        if (
            expectedVersion !== undefined &&
            expectedVersion !== null &&
            Number(expectedVersion) !== currentVersion
        ) {
            const error = new Error("CONFIG_VERSION_CONFLICT");
            error.code = "CONFIG_VERSION_CONFLICT";
            throw error;
        }

        const nextVersion = currentVersion + 1;

        const document = {
            ...config,
            published: true,
            scheduler: {
                timezone: DEFAULT_TZ,
                ...(config.scheduler || {})
            }
        };

        await connection.query(
            `INSERT INTO tools_right_sidebar_config
                (id, config_json, version)
             VALUES (1, ?, ?)
             ON DUPLICATE KEY UPDATE
                config_json = VALUES(config_json),
                version = VALUES(version)`,
            [
                JSON.stringify(document),
                nextVersion
            ]
        );

        await connection.commit();
        transactionStarted = false;

        return {
            config: document,
            version: nextVersion
        };

    } catch (error) {
        if (transactionStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error(
                    "[RIGHT SIDEBAR ROLLBACK ERROR]",
                    rollbackError
                );
            }
        }

        throw error;

    } finally {
        connection.release();
    }
}

function getZonedParts(date, timezone) {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone || DEFAULT_TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
    }).formatToParts(date);

    return Object.fromEntries(
        parts.map(part => [part.type, part.value])
    );
}

function campaignIsActive(block, timezone, now = new Date()) {
    if (!block || block.enabled === false) {
        return false;
    }

    const tz = block.timezone || timezone || DEFAULT_TZ;

    const parts = getZonedParts(now, tz);

    const date = `${parts.year}-${parts.month}-${parts.day}`;
    const time = `${parts.hour}:${parts.minute}`;
    const dateTime = `${date}T${time}`;

    for (const [key, operator] of [
        ["startAt", "min"],
        ["endAt", "max"]
    ]) {
        if (!block[key]) continue;

        const value = String(block[key]);
        let boundary = value;

        if (/Z$|[+-]\d{2}:?\d{2}$/.test(value)) {
            const parsed = new Date(value);

            if (!Number.isNaN(parsed.getTime())) {
                const p = getZonedParts(parsed, tz);

                boundary =
                    `${p.year}-${p.month}-${p.day}` +
                    `T${p.hour}:${p.minute}`;
            }
        } else {
            boundary = value.slice(0, 16).replace(" ", "T");
        }

        if (operator === "min" && dateTime < boundary) {
            return false;
        }

        if (operator === "max" && dateTime > boundary) {
            return false;
        }
    }

    if (block.startDate && date < String(block.startDate)) {
        return false;
    }

    if (block.endDate && date > String(block.endDate)) {
        return false;
    }

    if (block.startTime && block.endTime) {
        const start = String(block.startTime).slice(0, 5);
        const end = String(block.endTime).slice(0, 5);

        if (
            start <= end &&
            (time < start || time > end)
        ) {
            return false;
        }

        if (
            start > end &&
            !(time >= start || time <= end)
        ) {
            return false;
        }

    } else {
        if (
            block.startTime &&
            time < String(block.startTime).slice(0, 5)
        ) {
            return false;
        }

        if (
            block.endTime &&
            time > String(block.endTime).slice(0, 5)
        ) {
            return false;
        }
    }

    if (
        Array.isArray(block.daysOfWeek) &&
        block.daysOfWeek.length
    ) {
        const dayMap = {
            Sun: 0,
            Mon: 1,
            Tue: 2,
            Wed: 3,
            Thu: 4,
            Fri: 5,
            Sat: 6
        };

        const allowedDays = block.daysOfWeek.map(Number);

        if (!allowedDays.includes(dayMap[parts.weekday])) {
            return false;
        }
    }

    return true;
}

/*
 * BUILD PUBLIC CONFIG
 * Hàm xử lý cấu hình thuần.
 * Không truy vấn database.
 */
function buildPublicConfig(config, toolId) {
    if (
        config.enabled === false ||
        config.published !== true
    ) {
        return {
            enabled: false,
            blocks: [],
            workspaceEffect: {
                enabled: false
            }
        };
    }

    const source = config.tools?.[toolId];

    if (!source || source.enabled === false) {
        return {
            enabled: false,
            blocks: [],
            workspaceEffect: {
                enabled: false
            }
        };
    }

    const timezone =
        source.timezone ||
        config.scheduler?.timezone ||
        DEFAULT_TZ;

    const sourceBlocks = Array.isArray(source.blocks)
        ? source.blocks
        : (
            Array.isArray(source.items)
                ? source.items
                : []
        );

    const blocks = sourceBlocks
        .filter(block => campaignIsActive(block, timezone))
        .sort(
            (a, b) =>
                Number(a.order || 0) -
                Number(b.order || 0)
        );

    const effect =
        source.workspaceEffect ||
        config.workspaceEffect ||
        { enabled: false };

    return {
        enabled: true,
        width: source.width || null,
        timezone,
        blocks,
        items: blocks,
        workspaceEffect: effect
    };
}

/*
 * PUBLIC API
 * Chỉ truy vấn database một lần.
 * Không tự gọi đệ quy.
 */
async function getPublicConfig(toolId) {
    const stored = await getStoredConfig();

    return buildPublicConfig(
        stored.config,
        toolId
    );
}

module.exports = {
    getStoredConfig,
    saveConfig,
    getPublicConfig,
    validateConfig
};
