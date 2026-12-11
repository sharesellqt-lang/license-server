"use strict";

/* =========================================================
   WORDPRESS DOCS API
   ACCESS CONTROL: FREE / PRO / VIP / ADMIN
========================================================= */

const express = require("express");
const router = express.Router();

const auth = require("../middleware/auth");
const requireAdmin = require("../middleware/requireAdmin");

const WP_API_URL = "https://sharesell.net/wp-json/wp/v2";

const DOCS_PLAN_RANK = {
    free: 0,
    pro: 1,
    vip: 2
};

/* =========================================================
   GET USER ACCESS
========================================================= */

function getDocsUserAccess(req) {

    const user = req.user || {};

    const plan = String(user.plan || "free")
        .toLowerCase()
        .trim();

    return {
        plan: Object.prototype.hasOwnProperty.call(
            DOCS_PLAN_RANK,
            plan
        ) ? plan : "free",

        isAdmin: user.isAdmin === true
    };
}

/* =========================================================
   FETCH WORDPRESS CATEGORY MAP
========================================================= */

async function getDocsCategoryMap() {

    const response = await fetch(
        `${WP_API_URL}/categories?per_page=100`
    );

    if (!response.ok) {
        throw new Error(
            `WORDPRESS CATEGORY ERROR: ${response.status}`
        );
    }

    const categories = await response.json();

    if (!Array.isArray(categories)) {
        throw new Error("INVALID WORDPRESS CATEGORY RESPONSE");
    }

    return new Map(
        categories.map(category => [
            Number(category.id),
            String(category.slug || "").toLowerCase()
        ])
    );
}

/* =========================================================
   GET POST CATEGORY SLUGS
========================================================= */

function getDocsPostSlugs(post, categoryMap) {

    return (post.categories || [])
        .map(id => categoryMap.get(Number(id)))
        .filter(Boolean);
}

/* =========================================================
   CHECK POST PERMISSION
========================================================= */

function canViewDocsPost(post, categoryMap, access) {

    const slugs = getDocsPostSlugs(post, categoryMap);

    // ADMIN: toàn quyền
    if (access.isAdmin) {
        return true;
    }

    // ADMIN ONLY: chỉ admin
    if (
        slugs.includes("admin-only") ||
        slugs.includes("admin_only")
    ) {
        return false;
    }

    // Xác định cấp quyền yêu cầu
    let requiredRank = DOCS_PLAN_RANK.free;

    if (slugs.includes("pro")) {
        requiredRank = Math.max(
            requiredRank,
            DOCS_PLAN_RANK.pro
        );
    }

    if (slugs.includes("vip")) {
        requiredRank = Math.max(
            requiredRank,
            DOCS_PLAN_RANK.vip
        );
    }

    return DOCS_PLAN_RANK[access.plan] >= requiredRank;
}

/* =========================================================
   FETCH WORDPRESS POSTS
========================================================= */

async function fetchDocsPosts() {

    const allPosts = [];
    let page = 1;
    let totalPages = 1;

    do {

        const response = await fetch(
            `${WP_API_URL}/posts?per_page=100&page=${page}`
        );

        if (!response.ok) {
            throw new Error(
                `WORDPRESS POSTS ERROR: ${response.status}, PAGE: ${page}`
            );
        }

        const posts = await response.json();

        if (!Array.isArray(posts)) {
            throw new Error("INVALID WORDPRESS POSTS RESPONSE");
        }

        allPosts.push(...posts);

        totalPages = Number(
            response.headers.get("X-WP-TotalPages") || 1
        );

        page++;

    } while (page <= totalPages);

    console.log("DOCS TOTAL POSTS:", allPosts.length);

    return allPosts;
}


/* =========================================================
   ADMIN: GET ALL POSTS
========================================================= */

router.get(
    "/wp-admin-posts",
    auth,
    requireAdmin,
    async (req, res) => {

        try {

            const posts = await fetchDocsPosts();

            return res.json(posts);

        } catch (error) {

            console.error(
                "WP ADMIN POSTS ERROR:",
                error
            );

            return res.status(502).json({
                error: "WORDPRESS_API_ERROR"
            });
        }
    }
);


/* =========================================================
   USER: GET ALL VISIBLE POSTS
   CONTENT ACCESS IS CHECKED BY /wp-posts/:id
========================================================= */

router.get(
    "/wp-posts",
    auth,
    async (req, res) => {

        try {

            const access = getDocsUserAccess(req);

            const [posts, categoryMap] = await Promise.all([
                fetchDocsPosts(),
                getDocsCategoryMap()
            ]);

            // ADMIN: nhìn thấy tất cả
            if (access.isAdmin) {
                return res.json(posts);
            }

            // Người dùng thường:
            // - Nhìn thấy bài FREE
            // - Nhìn thấy bài PRO
            // - Nhìn thấy bài VIP
            // - Không nhìn thấy bài ADMIN ONLY
            const visiblePosts = posts.filter(post => {

                const slugs = getDocsPostSlugs(
                    post,
                    categoryMap
                );

                return !(
                    slugs.includes("admin-only") ||
                    slugs.includes("admin_only")
                );

            });

            return res.json(visiblePosts);

        } catch (error) {

            console.error(
                "WP POSTS ERROR:",
                error
            );

            return res.status(502).json({
                error: "WORDPRESS_API_ERROR"
            });
        }
    }
);

// USER: GET SINGLE POST WITH ACCESS CHECK
router.get(
    "/wp-posts/:id",
    auth,
    async (req, res) => {

        try {

            const postId = Number(req.params.id);

            if (
                !Number.isInteger(postId) ||
                postId <= 0
            ) {
                return res.status(400).json({
                    error: "INVALID_POST_ID"
                });
            }

            const access = getDocsUserAccess(req);

            const [postResponse, categoryMap] = await Promise.all([

                fetch(
                    `${WP_API_URL}/posts/${postId}`
                ),

                getDocsCategoryMap()

            ]);

            if (postResponse.status === 404) {
                return res.status(404).json({
                    error: "POST_NOT_FOUND"
                });
            }

            if (!postResponse.ok) {
                throw new Error(
                    `WORDPRESS POST DETAIL ERROR: ${postResponse.status}`
                );
            }

            const post = await postResponse.json();

            // Kiểm tra quyền trước khi trả nội dung
            if (!canViewDocsPost(post, categoryMap, access)) {

                return res.status(403).json({
                    error: "ACCESS_DENIED",
                    message: "Bạn không có quyền xem bài viết này."
                });
            }

            return res.json(post);

        } catch (error) {

            console.error(
                "WP POST DETAIL ERROR:",
                error
            );

            return res.status(502).json({
                error: "WORDPRESS_API_ERROR"
            });
        }
    }
);

/* =========================================================
   USER: GET CATEGORIES BY PERMISSION
========================================================= */

router.get(
    "/wp-categories",
    auth,
    async (req, res) => {

        try {

            const response = await fetch(
                `${WP_API_URL}/categories?per_page=100`
            );

            if (!response.ok) {
                throw new Error(
                    `WORDPRESS CATEGORY ERROR: ${response.status}`
                );
            }

            const categories = await response.json();

            if (!Array.isArray(categories)) {
                throw new Error(
                    "INVALID WORDPRESS CATEGORY RESPONSE"
                );
            }

            const access = getDocsUserAccess(req);

            // Admin được nhìn thấy tất cả danh mục
            if (access.isAdmin) {
                return res.json(categories);
            }

            // FREE / PRO / VIP không nhìn thấy Admin Only
            const allowedCategories = categories.filter(category => {

                const slug = String(category.slug || "")
                    .toLowerCase()
                    .trim();

                return ![
                    "admin-only",
                    "admin_only"
                ].includes(slug);

            });

            return res.json(allowedCategories);

        } catch (error) {

            console.error(
                "WP CATEGORIES ERROR:",
                error
            );

            return res.status(502).json({
                error: "WORDPRESS_CATEGORY_API_ERROR"
            });
        }
    }
);

router.get("/wp-access", auth, (req, res) => {
  res.json({
    plan: req.user.plan,
    isAdmin: req.user.isAdmin === true
  });
});

/* =========================================================
   EXPORT ROUTER
========================================================= */

module.exports = router;