
/* =====================================================
   TOOLS HUB — BACKEND AUTHENTICATION MIDDLEWARE

   Chức năng:
   - Xác minh Bearer JWT.
   - Kiểm tra JWT_SECRET và tính hợp lệ của token.
   - Truy vấn tài khoản thực tế từ bảng users.
   - Xác minh quyền Admin từ bảng admin.
   - Chuẩn hóa Plan FREE / PRO / VIP.
   - Tự động hạ Plan về FREE khi hết hạn.
   - Chống ghi đè Plan khi tài khoản được gia hạn đồng thời.
   - Gắn thông tin tài khoản đã xác minh vào req.user.

   Dữ liệu cung cấp:
   - req.user.id
   - req.user.email
   - req.user.plan
   - req.user.expireAt
   - req.user.isAdmin

   Database:
   - Giữ nguyên ../db.
   - Giữ nguyên db.query().

===================================================== */

"use strict";

const jwt = require("jsonwebtoken");
const db = require("../db");


/* =====================================================
   AUTHENTICATION MIDDLEWARE
===================================================== */

module.exports = async (req, res, next) => {
    try {

        // =====================================
        // 1. AUTH HEADER
        // =====================================

        const authHeader = req.headers.authorization || "";
        const parts = authHeader.trim().split(/\s+/);

        if (!authHeader.trim()) {
            return res.status(401).json({
                error: "No token"
            });
        }

        // Chỉ chấp nhận đúng định dạng Bearer token.
        if (
            parts.length !== 2 ||
            parts[0].toLowerCase() !== "bearer" ||
            !parts[1]
        ) {
            return res.status(401).json({
                error: "Invalid authorization header"
            });
        }

        const token = parts[1];


        // =====================================
        // 2. JWT SECRET
        // =====================================

        if (!process.env.JWT_SECRET) {
            console.error("AUTH ERROR: JWT_SECRET is missing");

            return res.status(500).json({
                error: "Authentication service is not configured"
            });
        }


        // =====================================
        // 3. VERIFY JWT
        // =====================================

        let decoded;

        try {
            decoded = jwt.verify(
                token,
                process.env.JWT_SECRET
            );

        } catch (err) {
            return res.status(401).json({
                error: "Invalid or expired token"
            });
        }

        const userId = decoded?.id || decoded?.userId;

        if (!userId) {
            return res.status(401).json({
                error: "Invalid token"
            });
        }


        // =====================================
        // 4. GET REAL USER FROM DATABASE
        // =====================================

        let rows;

        try {
            [rows] = await db.query(
                `
                SELECT
                    id,
                    email,
                    plan,
                    expire_at
                FROM users
                WHERE id = ?
                LIMIT 1
                `,
                [userId]
            );

        } catch (err) {
            console.error("AUTH DATABASE ERROR:", {
                message: err.message,
                code: err.code,
                errno: err.errno,
                syscall: err.syscall,
                fatal: err.fatal,
                userId
            });

            return res.status(500).json({
                error: "Database connection failed"
            });
        }


        // =====================================
        // 5. USER NOT FOUND
        // =====================================

        if (!rows || rows.length === 0) {
            return res.status(401).json({
                error: "User not found"
            });
        }

        let user = rows[0];


        // =====================================
        // 6. VERIFY ADMIN FROM DATABASE
        // =====================================

        let isAdmin = false;

        try {
            const [adminRows] = await db.query(
                `
                SELECT id
                FROM admin
                WHERE email = ?
                LIMIT 1
                `,
                [user.email]
            );

            isAdmin = Array.isArray(adminRows) &&
                adminRows.length > 0;

        } catch (err) {
            console.error("ADMIN CHECK ERROR:", {
                message: err.message,
                code: err.code,
                userId,
                email: user.email
            });

            return res.status(500).json({
                error: "Unable to verify administrator permissions"
            });
        }


        // =====================================
        // 7. NORMALIZE PLAN
        // =====================================

        const validPlans = ["free", "pro", "vip"];

        let plan = String(
            user.plan || "free"
        ).toLowerCase().trim();

        if (!validPlans.includes(plan)) {
            console.error("INVALID USER PLAN:", {
                userId: user.id,
                plan: user.plan
            });

            plan = "free";
        }


        // =====================================
        // 8. AUTO EXPIRE PLAN
        // =====================================

        if (user.expire_at && plan !== "free") {

            let expiryRows;

            try {
                [expiryRows] = await db.query(
                    `
                    SELECT
                        expire_at,
                        expire_at <= NOW() AS is_expired
                    FROM users
                    WHERE id = ?
                    LIMIT 1
                    `,
                    [user.id]
                );

            } catch (err) {
                console.error("PLAN EXPIRY CHECK ERROR:", {
                    message: err.message,
                    code: err.code,
                    userId: user.id
                });

                return res.status(500).json({
                    error: "Unable to verify plan expiration"
                });
            }

            if (
                expiryRows &&
                expiryRows.length > 0 &&
                Number(expiryRows[0].is_expired) === 1
            ) {
                const originalExpireAt = expiryRows[0].expire_at;

                let updateResult;

                try {
                    const [result] = await db.query(
                        `
                        UPDATE users
                        SET
                            plan = 'free',
                            expire_at = NULL
                        WHERE id = ?
                          AND expire_at = ?
                          AND expire_at <= NOW()
                        `,
                        [
                            user.id,
                            originalExpireAt
                        ]
                    );

                    updateResult = result;

                } catch (err) {
                    console.error("PLAN EXPIRY UPDATE ERROR:", {
                        message: err.message,
                        code: err.code,
                        userId: user.id
                    });

                    return res.status(500).json({
                        error: "Unable to update expired plan"
                    });
                }

                if (updateResult.affectedRows > 0) {
                    plan = "free";
                    user.expire_at = null;

                } else {
                    // Có thể tài khoản đã được gia hạn
                    // trong lúc kiểm tra hết hạn.
                    try {
                        const [freshRows] = await db.query(
                            `
                            SELECT
                                id,
                                email,
                                plan,
                                expire_at
                            FROM users
                            WHERE id = ?
                            LIMIT 1
                            `,
                            [user.id]
                        );

                        if (!freshRows || freshRows.length === 0) {
                            return res.status(401).json({
                                error: "User not found"
                            });
                        }

                        user = freshRows[0];

                        plan = String(
                            user.plan || "free"
                        ).toLowerCase().trim();

                        if (!validPlans.includes(plan)) {
                            plan = "free";
                        }

                    } catch (err) {
                        console.error("PLAN REFRESH ERROR:", {
                            message: err.message,
                            code: err.code,
                            userId: user.id
                        });

                        return res.status(500).json({
                            error: "Unable to refresh user plan"
                        });
                    }
                }
            }
        }


        // =====================================
        // 9. ATTACH VERIFIED USER
        // =====================================

        req.user = {
            id: user.id,
            email: user.email,
            plan,
            expireAt: user.expire_at,
            isAdmin: isAdmin === true
        };


        // =====================================
        // 10. NEXT
        // =====================================

        return next();

    } catch (err) {
        console.error("AUTH MIDDLEWARE ERROR:", {
            message: err.message,
            code: err.code,
            stack: err.stack
        });

        return res.status(500).json({
            error: "Authentication service error"
        });
    }
};
