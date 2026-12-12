CREATE TABLE IF NOT EXISTS tools_right_sidebar_config (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    config_json LONGTEXT NOT NULL,
    version BIGINT UNSIGNED NOT NULL DEFAULT 1,
    updated_by BIGINT UNSIGNED NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT chk_tools_right_sidebar_singleton CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO tools_right_sidebar_config (id, config_json, version, updated_by)
VALUES (1, '{"enabled":true,"published":true,"tools":{},"workspaceEffect":{"enabled":false,"scope":"workspace"},"scheduler":{"timezone":"Asia/Ho_Chi_Minh"}}', 1, NULL)
ON DUPLICATE KEY UPDATE id = VALUES(id);
