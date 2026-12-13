
"use strict";

const db = require("../db");
const { writeAudit } = require("./contributor.audit.service");

function positiveId(value) {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function createError(code) {
    const error = new Error(code);
    error.code = code;
    return error;
}

async function getCurrentAgreement(userId) {
    const buyerId = positiveId(userId);

    if (!buyerId) {
        throw createError("INVALID_USER_ID");
    }

    const [rows] = await db.execute(
        `SELECT
            a.id,
            a.agreement_type,
            a.version,
            a.title,
            a.content,
            a.effective_at,
            a.created_at,
            CASE
                WHEN ba.id IS NULL THEN 0
                ELSE 1
            END AS accepted
         FROM marketplace_agreements a
         LEFT JOIN marketplace_buyer_agreements ba
            ON ba.agreement_id = a.id
            AND ba.buyer_id = ?
         WHERE a.agreement_type = 'buyer'
           AND a.status = 'active'
           AND (
                a.effective_at IS NULL
                OR a.effective_at <= NOW()
           )
         ORDER BY a.effective_at DESC, a.id DESC
         LIMIT 1`,
        [buyerId]
    );

    return rows[0] || null;
}

async function getCurrentAgreementForUpdate(conn) {
    const [rows] = await conn.execute(
        `SELECT
            id,
            agreement_type,
            version,
            title,
            content,
            effective_at
         FROM marketplace_agreements
         WHERE agreement_type = 'buyer'
           AND status = 'active'
           AND (
                effective_at IS NULL
                OR effective_at <= NOW()
           )
         ORDER BY effective_at DESC, id DESC
         LIMIT 1
         FOR UPDATE`
    );

    return rows[0] || null;
}

async function hasAcceptedAgreement(conn, buyerId, agreementId) {
    const [rows] = await conn.execute(
        `SELECT id
         FROM marketplace_buyer_agreements
         WHERE buyer_id = ?
           AND agreement_id = ?
         LIMIT 1`,
        [buyerId, agreementId]
    );

    return rows.length > 0;
}

async function acceptCurrentAgreement(userId, agreementId, audit = {}) {
    const buyerId = positiveId(userId);
    const requestedAgreementId = positiveId(agreementId);

    if (!buyerId) {
        throw createError("INVALID_USER_ID");
    }

    if (!requestedAgreementId) {
        throw createError("INVALID_AGREEMENT_ID");
    }

    const conn = await db.getConnection();

    try {
        await conn.beginTransaction();

        // Khóa tài khoản để tránh xử lý đồng thời không cần thiết.
        const [users] = await conn.execute(
            `SELECT id
             FROM users
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [buyerId]
        );

        if (!users.length) {
            throw createError("USER_NOT_FOUND");
        }

        // Luôn kiểm tra chính sách hiện hành trong transaction.
        const agreement = await getCurrentAgreementForUpdate(conn);

        if (!agreement) {
            throw createError("BUYER_AGREEMENT_NOT_AVAILABLE");
        }

        if (Number(agreement.id) !== requestedAgreementId) {
            throw createError("BUYER_AGREEMENT_CHANGED");
        }

        const alreadyAccepted = await hasAcceptedAgreement(
            conn,
            buyerId,
            requestedAgreementId
        );

        if (!alreadyAccepted) {
            const [result] = await conn.execute(
                `INSERT INTO marketplace_buyer_agreements (
                    buyer_id,
                    agreement_id,
                    accepted_by_user_id,
                    accepted_at,
                    ip_address,
                    user_agent
                ) VALUES (?, ?, ?, NOW(), ?, ?)`,
                [
                    buyerId,
                    requestedAgreementId,
                    buyerId,
                    audit.ipAddress || null,
                    audit.userAgent || null
                ]
            );

            await writeAudit(conn, {
                actorUserId: buyerId,
                targetUserId: buyerId,
                action: "marketplace.buyer.agreement_accepted",
                entityType: "marketplace_buyer_agreement",
                entityId: result.insertId,
                oldData: null,
                newData: {
                    buyerId,
                    agreementId: requestedAgreementId,
                    version: agreement.version
                }
            });
        }

        await conn.commit();

        return {
            accepted: true,
            alreadyAccepted,
            agreementId: requestedAgreementId,
            version: agreement.version,
            acceptedAt: new Date()
        };
    } catch (error) {
        try {
            await conn.rollback();
        } catch (_) {}

        if (error?.code === "ER_DUP_ENTRY") {
            return {
                accepted: true,
                alreadyAccepted: true,
                agreementId: requestedAgreementId
            };
        }

        throw error;
    } finally {
        conn.release();
    }
}

/**
 * Dùng để kiểm tra trước khi tạo đơn hàng.
 *
 * Nếu chưa có chính sách Buyer hiện hành thì không chặn.
 * Nếu đã có chính sách hiện hành nhưng Buyer chưa chấp thuận
 * thì trả về BUYER_AGREEMENT_REQUIRED.
 */
async function assertCurrentAgreementAccepted(userId) {
    const buyerId = positiveId(userId);

    if (!buyerId) {
        throw createError("INVALID_USER_ID");
    }

    const agreement = await getCurrentAgreement(buyerId);

    if (!agreement) {
        return true;
    }

    if (Number(agreement.accepted) !== 1) {
        throw createError("BUYER_AGREEMENT_REQUIRED");
    }

    return true;
}

module.exports = {
    getCurrentAgreement,
    acceptCurrentAgreement,
    assertCurrentAgreementAccepted
};
