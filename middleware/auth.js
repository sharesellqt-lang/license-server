
"use strict";

/* =========================================================
   TOOLS HUB — AUTHENTICATION MIDDLEWARE

   Description:
   - Verify Bearer JWT
   - Load user from database
   - Check subscription expiration
   - Synchronize expired plans to FREE
   - Verify administrator status
   - Attach authenticated user to req.user

   Relationships:
   - users table
   - admin table
   - JWT_SECRET
   - optionalAuth.js
   - feature.service.js

   Usage:
   app.use(authMiddleware)
   router.get("/protected", authMiddleware, handler)

   Symptoms handled:
   - Missing or invalid token
   - Invalid JWT
   - Missing user
   - Expired subscription
   - Database errors
========================================================= */

const jwt = require("jsonwebtoken");
const db = require("../config/db");


/* =========================================================
   RESPONSE HELPERS
========================================================= */

function unauthorized(res, message = "Unauthorized") {
    return res.status(401).json({
        success: false,
        message
    });
}

function serverError(res, message = "Internal server error") {
    return res.status(500).json({
        success: false,
        message
    });
}


/* =========================================================
   AUTHENTICATION MIDDLEWARE
========================================================= */

async function authMiddleware(req, res, next) {
    try {

        /* =====================================================
           1. VALIDATE AUTHORIZATION HEADER
        ===================================================== */

        const authHeader = req.headers.authorization || "";
        const parts = authHeader.trim().split(/\s+/);

        if (
            parts.length !== 2 ||
            parts[0].toLowerCase() !== "bearer" ||
            !parts[1]
        ) {
            return unauthorized(res, "Invalid authorization header");
        }

        const token = parts[1];


        /* =====================================================
           2. VALIDATE JWT SECRET
        ===================================================== */

        const secret = process.env.JWT_SECRET;

        if (!secret) {
            console.error("[AUTH] JWT_SECRET is not configured");

            return serverError(res, "Authentication service unavailable");
        }


        /* =====================================================
           3. VERIFY JWT
        ===================================================== */

        let decoded;

        try {
            decoded = jwt.verify(token, secret);
        } catch (error) {
            return unauthorized(res, "Invalid or expired token");
        }

        const userId = decoded?.id || decoded?.userId;

        if (!userId) {
            return unauthorized(res, "Invalid token payload");
        }


        /* =====================================================
           4. LOAD USER
        ===================================================== */

        const [userRows] = await db.query(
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

        if (!userRows || userRows.length === 0) {
            return unauthorized(res, "User not found");
        }

        let user = userRows[0];


        /* =====================================================
           5. VERIFY ADMIN
        ===================================================== */

        let isAdmin = false;

        if (user.email) {
            const [adminRows] = await db.query(
                `
                SELECT id
                FROM admin
                WHERE email = ?
                LIMIT 1
                `,
                [user.email]
            );

            isAdmin = Array.isArray(adminRows) && adminRows.length > 0;
        }


        /* =====================================================
           6. NORMALIZE PLAN
        ===================================================== */

        const validPlans = ["free", "pro", "vip"];

        let plan = String(user.plan || "free").toLowerCase().trim();

        if (!validPlans.includes(plan)) {
            console.error(
                "[AUTH] Invalid user plan:",
                user.id,
                user.plan
            );

            plan = "free";
        }


        /* =====================================================
           7. CHECK SUBSCRIPTION EXPIRATION

           Use database NOW() to avoid timezone differences.

           Conditional UPDATE prevents an expired-plan check
           from overwriting a concurrent subscription renewal.
        ===================================================== */

        if (user.expire_at && plan !== "free") {

            const [expiryRows] = await db.query(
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

            if (expiryRows && expiryRows.length > 0) {

                const expiry = expiryRows[0];

                if (Number(expiry.is_expired) === 1) {

                    const [updateResult] = await db.query(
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
                            expiry.expire_at
                        ]
                    );

                    /*
                     * If another request renewed the subscription
                     * before this UPDATE, affectedRows will be 0.
                     * Reload the account to avoid using stale data.
                     */
                    if (updateResult.affectedRows > 0) {

                        user.plan = "free";
                        user.expire_at = null;

                    } else {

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
                            return unauthorized(res, "User not found");
                        }

                        user = freshRows[0];
                    }
                }
            }
        }


        /* =====================================================
           8. NORMALIZE FINAL PLAN
        ===================================================== */

        plan = String(user.plan || "free").toLowerCase().trim();

        if (!validPlans.includes(plan)) {
            console.error(
                "[AUTH] Invalid refreshed user plan:",
                user.id,
                user.plan
            );

            plan = "free";
        }


        /* =====================================================
           9. ATTACH USER TO REQUEST

           Keep this structure compatible with existing APIs.
        ===================================================== */

        req.user = {
            id: user.id,
            email: user.email,
            plan,
            expireAt: user.expire_at,
            isAdmin: isAdmin === true
        };


        /* =====================================================
           10. CONTINUE
        ===================================================== */

        return next();

    } catch (error) {

        console.error("[AUTH] Authentication middleware error:", error);

        return serverError(res, "Authentication service error");
    }
}


module.exports = authMiddleware;
