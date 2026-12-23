
"use strict";

const express = require("express");
const router = express.Router();
const db = require("../db");

const auth = require("../middleware/auth");
const requireContributorPermission =
    require("../middleware/requireContributorPermission");

const taskService = require("../services/contributor.task.service");
const referralService = require("../services/rewards.referral.service");
const rbacService = require("../services/contributor.rbac.admin.service");
const {
    handleEvidenceUpload
} = require("../middleware/contributor.evidence.upload");
const evidenceFileService =
    require("../services/contributor.submission.file.service");
function handleError(res, err, label) {
    console.error(`[CONTRIBUTOR ${label}]`, err);

    const errors = {
        INVALID_USER_ID: 400,
        INVALID_TASK_ID: 400,
        INVALID_ASSIGNMENT_ID: 400,
        INVALID_REVIEWER_ID: 400,
        INVALID_SUBMISSION_ID: 400,
        INVALID_REVIEW_DECISION: 400,
        INVALID_REWARD: 400,
        INVALID_DATA: 400,
        INVALID_ATTACHMENTS: 400,
        INVALID_ATTACHMENT_URL: 400,
        INVALID_CANCEL_REASON: 400,
        INVALID_FEEDBACK: 400,
        SUBMISSION_CONTENT_REQUIRED: 400,
        INVALID_EVIDENCE_ID: 400,
        INVALID_ROLE_KEY: 400,
        POLICY_ACCEPTANCE_REQUIRED: 400,
        INVALID_POLICY_VERSION: 400,
        POLICY_NOT_AVAILABLE: 404,

        TASK_NOT_FOUND: 404,
        ASSIGNMENT_NOT_FOUND: 404,
        SUBMISSION_NOT_FOUND: 404,
        CONTRIBUTOR_ROLE_NOT_FOUND: 404,
        TARGET_USER_NOT_FOUND: 404,

        TASK_NOT_AVAILABLE: 409,
        TASK_DEADLINE_PASSED: 409,
        TASK_ALREADY_ACCEPTED: 409,
        TASK_FULL: 409,
        TASK_CLOSED: 409,
        ASSIGNMENT_NOT_SUBMITTABLE: 409,
        ASSIGNMENT_CANNOT_BE_CANCELLED: 409,
        REVISION_NOT_REQUESTED: 409,
        SUBMISSION_ALREADY_REVIEWED: 409,
        REWARD_ALREADY_GRANTED: 409,
        ASSIGNMENT_NOT_REVIEWABLE: 409,
        POLICY_NOT_AVAILABLE: 409,

        SELF_REVIEW_NOT_ALLOWED: 403,
                // Evidence upload
        EVIDENCE_FILE_REQUIRED: 400,
        EVIDENCE_FILE_TOO_LARGE: 400,
        EVIDENCE_FILE_LIMIT: 400,
        INVALID_EVIDENCE_TYPE: 400,
        INVALID_EVIDENCE_SIGNATURE: 400,
        INVALID_EVIDENCE_FILE: 400,
        INVALID_STORAGE_PROVIDER: 500,
        POLICY_VERSION_NOT_CONFIGURED: 500,
        EVIDENCE_NOT_FOUND: 404,
        EVIDENCE_NOT_READY: 409,
    };

    const status = errors[err.message] || 500;

    return res.status(status).json({
        success: false,
        error: status === 500
            ? "CONTRIBUTOR_OPERATION_FAILED"
            : err.message
    });
}

function getAuditInfo(req) {
    return {
        ipAddress: req.ip,
        userAgent: req.get("user-agent") || null
    };
}

// GET /api/contributor/me/access
router.get("/me/access", auth, async (req, res) => {
    try {
        const access = await rbacService.getUserAccess(req.user.id);

        return res.json({
            success: true,
            access
        });
    } catch (err) {
        return handleError(res, err, "MY ACCESS");
    }
});

/* =====================================================
   GET /api/contributor/policy/current
   Function: Lấy chính sách CTV đang có hiệu lực.
   Description: Chỉ trả về chính sách đã được công bố.
   Relationship: contributor_policies, MySQL.
   Usage: Frontend tải chính sách trước khi kích hoạt CTV.
===================================================== */

router.get("/policy/current", auth, async (req, res) => {
    try {
        const [rows] = await db.execute(
            `SELECT
                policy_version AS policyVersion,
                title,
                content,
                issue_date AS issueDate,
                effective_date AS effectiveDate
             FROM contributor_policies
             WHERE status = 'active'
               AND (
                    effective_date IS NULL
                    OR effective_date <= CURRENT_DATE()
               )
             ORDER BY
                effective_date DESC,
                updated_at DESC,
                id DESC
             LIMIT 1`
        );

        if (!rows.length) {
            const err = new Error("POLICY_NOT_AVAILABLE");
            throw err;
        }

        const policy = rows[0];

        return res.json({
            success: true,
            policy
        });

    } catch (err) {
        return handleError(res, err, "CURRENT POLICY");
    }
});
/* =====================================================
   POST /api/contributor/me/activate
   Function: Kích hoạt Contributor cơ bản sau khi đồng ý chính sách.
   Description: Xác minh sự đồng ý và kích hoạt Contributor.
   Relationship: auth -> policy validation -> RBAC service.
   Usage: Gọi sau khi người dùng xác nhận Chính sách CTV.
===================================================== */

router.post("/me/activate", auth, async (req, res) => {
    try {
        const result = await rbacService.activateBasicContributor(
            req.user.id,
            getAuditInfo(req),
            {
                accepted: req.body?.accepted,
                policyVersion: req.body?.policyVersion
            }
        );

        const access = await rbacService.getUserAccess(req.user.id);

        return res.status(result.activated ? 201 : 200).json({
            success: true,
            message: result.activated
                ? "Contributor activated successfully"
                : "Contributor is already active",
            activation: result,
            access
        });

    } catch (err) {
        return handleError(res, err, "ACTIVATE CONTRIBUTOR");
    }
});
// GET /api/contributor/tasks
// Người dùng đã đăng nhập được xem danh sách nhiệm vụ,
// không yêu cầu phải kích hoạt Contributor.
router.get("/tasks", auth, async (req, res) => {
    try {
        const result = await taskService.getTasks(
            req.query.page,
            req.query.limit
        );

        return res.json({
            success: true,
            ...result
        });
    } catch (err) {
        return handleError(res, err, "TASK LIST");
    }
});

// GET /api/contributor/tasks/:id
// Người dùng đã đăng nhập được xem chi tiết nhiệm vụ.
router.get("/tasks/:id", auth, async (req, res) => {
    try {
        const task = await taskService.getTaskById(req.params.id);

        return res.json({
            success: true,
            task
        });
    } catch (err) {
        return handleError(res, err, "TASK DETAIL");
    }
});

// POST /api/contributor/tasks/:id/accept
router.post(
    "/tasks/:id/accept",
    auth,
    requireContributorPermission("task.accept"),
    async (req, res) => {
        try {
            const result = await taskService.acceptTask(
                req.user.id,
                req.params.id,
                getAuditInfo(req)
            );

            return res.status(201).json({
                success: true,
                assignment: result
            });
        } catch (err) {
            return handleError(res, err, "ACCEPT TASK");
        }
    }
);

// POST /api/contributor/assignments/:id/cancel
router.post(
    "/assignments/:id/cancel",
    auth,
    requireContributorPermission("task.accept"),
    async (req, res) => {
        try {
            const result = await taskService.cancelAssignment(
                req.user.id,
                req.params.id,
                req.body?.reason,
                getAuditInfo(req)
            );

            return res.json({
                success: true,
                assignment: result
            });
        } catch (err) {
            return handleError(res, err, "CANCEL ASSIGNMENT");
        }
    }
);

// POST /api/contributor/assignments/:id/submit
// POST /api/contributor/assignments/:id/submit
// Description: Tiếp nhận bài nộp kèm tối đa 10 ảnh minh chứng.
// Relationship: Multer -> submitWork() -> evidence file service.
router.post(
    "/assignments/:id/submit",
    auth,
    requireContributorPermission("submission.create"),
    handleEvidenceUpload,
    (err, req, res, next) => {
        if (err) {
            return handleError(res, err, "EVIDENCE UPLOAD");
        }

        next();
    },
    
    async (req, res) => {
        try {
            const result = await taskService.submitWork(
                req.user.id,
                req.params.id,
                req.body,
                getAuditInfo(req),
                req.files || []
            );

            return res.json({
                success: true,
                data: result
            });
        } catch (err) {
            return handleError(res, err, "SUBMIT WORK");
        }
    }
);
// POST /api/contributor/submissions/:id/review
router.post(
    "/submissions/:id/review",
    auth,
    requireContributorPermission("submission.review"),
    async (req, res) => {
        try {
            const result = await taskService.reviewSubmission(
                req.user.id,
                req.params.id,
                req.body,
                getAuditInfo(req)
            );

            return res.json({
                success: true,
                review: result
            });
        } catch (err) {
            return handleError(res, err, "REVIEW SUBMISSION");
        }
    }
);

// GET /api/contributor/submissions/:id/evidence
// Chỉ người có quyền submission.review được xem ảnh minh chứng.
router.get(
    "/submissions/:id/evidence",
    auth,
    requireContributorPermission("submission.review"),
    async (req, res) => {
        try {
            const evidence =
                await evidenceFileService.getCleanEvidence(
                    req.params.id
                );

            res.setHeader(
                "Content-Type",
                evidence.mimeType
            );

            res.setHeader(
                "Content-Length",
                String(evidence.fileSize)
            );

            res.setHeader(
                "Content-Disposition",
                "inline; filename=\"evidence\""
            );

            res.setHeader(
                "Cache-Control",
                "private, no-store, max-age=0"
            );

            res.setHeader("X-Content-Type-Options", "nosniff");

            evidence.stream.on("error", err => {
                console.error("[CONTRIBUTOR EVIDENCE STREAM]", err);

                if (!res.headersSent) {
                    return res.status(500).json({
                        success: false,
                        error: "CONTRIBUTOR_OPERATION_FAILED"
                    });
                }

                res.destroy(err);
            });

            evidence.stream.pipe(res);

        } catch (err) {
            return handleError(
                res,
                err,
                "VIEW SUBMISSION EVIDENCE"
            );
        }
    }
);
// GET /api/contributor/my-assignments
router.get(
    "/my-assignments",
    auth,
    requireContributorPermission("task.view"),
    async (req, res) => {
        try {
            const assignments = await taskService.getMyAssignments(
                req.user.id
            );

            return res.json({
                success: true,
                assignments
            });
        } catch (err) {
            return handleError(res, err, "MY ASSIGNMENTS");
        }
    }
);

// GET /api/contributor/my-submissions
router.get(
    "/my-submissions",
    auth,
    requireContributorPermission("submission.view"),
    async (req, res) => {
        try {
            const submissions = await taskService.getMySubmissions(
                req.user.id
            );

            return res.json({
                success: true,
                submissions
            });
        } catch (err) {
            return handleError(res, err, "MY SUBMISSIONS");
        }
    }
);

// GET /api/contributor/my-referral
router.get("/my-referral", auth, async (req, res) => {
    try {
        const referral = await referralService.getMyReferral(req.user.id);

        return res.json({
            success: true,
            referral
        });
    } catch (err) {
        return handleError(res, err, "MY REFERRAL");
    }
});

module.exports = router;
