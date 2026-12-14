
"use strict";

const jwt = require("jsonwebtoken");
const db = require("../db");

module.exports = async (req, res, next) => {
    try {
        // =====================================
        // 1. AUTH HEADER
        // =====================================

        const authHeader = req.headers.authorization || "";

        if (!authHeader.trim()) {
            return res.status(401).json({
                error: "No token"
            });
        }

        // Hỗ trợ Bearer token với nhiều khoảng trắng.
        const [scheme, token] = authHeader.trim().split(/\s+/);

        if (
            scheme?.toLowerCase() !== "bearer" ||
            !token
        ) {
            return res.status(401).json({
                error: "Invalid authorization header"
            });
        }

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

        const user = rows[0];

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

            // Không được âm thầm bỏ qua lỗi xác minh ADMIN.
            return res.status(500).json({
                error: "Unable to verify administrator permissions"
            });
        }

        // =====================================
        // 7. NORMALIZE PLAN
        // =====================================

        let plan = String(
            user.plan || "free"
        ).toLowerCase().trim();

        if (!["free", "pro", "vip"].includes(plan)) {
            plan = "free";
        }

        // =====================================
        // 8. AUTO EXPIRE PLAN
        // =====================================

        if (user.expire_at) {
            const expireTime = new Date(user.expire_at);

            if (isNaN(expireTime.getTime())) {
                console.error("INVALID PLAN EXPIRY DATE:", {
                    userId,
                    expireAt: user.expire_at
                });

                return res.status(500).json({
                    error: "Invalid plan expiration data"
                });
            }

            if (expireTime.getTime() <= Date.now()) {
                try {
                    await db.query(
                        `
                        UPDATE users
                        SET
                            plan = 'free',
                            expire_at = NULL
                        WHERE id = ?
                        `,
                        [user.id]
                    );

                    plan = "free";
                    user.expire_at = null;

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

        return res.status(401).json({
            error: "Invalid token"
        });
    }
};
