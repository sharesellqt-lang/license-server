
"use strict";

/* =========================================================
   WORDPRESS DOCS API
   ACCESS CONTROL: GUEST / FREE / PRO / VIP / ADMIN

   POLICY:
   - GUEST: FREE only, no login required.
   - FREE: FREE only.
   - PRO: FREE + PRO.
   - VIP: FREE + PRO + VIP.
   - ADMIN: All posts, including ADMIN ONLY.

   SECURITY:
   - Backend is the authority for access decisions.
   - Invalid authentication tokens must not downgrade to Guest.
   - Restricted post content is never returned without permission.
========================================================= */

const express = require("express");
const router = express.Router();

const auth = require("../middleware/auth");
const optionalAuth = require("../middleware/optionalAuth");
const requireAdmin = require("../middleware/requireAdmin");
const {
    canAccessFeature
} = require("../services/feature.service");

const WP_API_URL = "https://sharesell.net/wp-json/wp/v2";

const DOCS_PLAN_RANK = Object.freeze({
    free: 0,
    pro: 1,
    vip: 2
});

const ADMIN_CATEGORY_SLUGS = [
    "admin-only",
    "admin_only"
];

/* =====================================================
   DOCS CACHE CONFIGURATION
===================================================== */

const DOCS_CATEGORY_CACHE_TTL = 10 * 60 * 1000;
const DOCS_POSTS_CACHE_TTL = 5 * 60 * 1000;
const DOCS_STALE_CACHE_TTL = 30 * 60 * 1000;

let wpCategoriesCache = {
    data: null,
    expiresAt: 0,
    staleUntil: 0
};

let wpCategoriesRequest = null;

let wpPostsCache = {
    data: null,
    expiresAt: 0,
    staleUntil: 0
};

let wpPostsRequest = null;

/* =====================================================
   GET AUTHENTICATED USER ACCESS

   Guest:
   - No user object.
   - Default plan FREE.

   Authenticated:
   - Use plan from auth middleware.
   - Never trust Client-supplied plan.

   Invalid plan:
   - Fail closed to FREE.
===================================================== */
async function getDocsUserAccess(req) {

    const user = req.user || null;

    if (!user || !user.id) {
        return {
            plan: "free",
            rank: DOCS_PLAN_RANK.free,
            isAdmin: false,
            isGuest: true
        };
    }

    const rawPlan = String(user.plan || "free")
        .toLowerCase()
        .trim();

    const validPlan = Object.prototype.hasOwnProperty.call(
        DOCS_PLAN_RANK,
        rawPlan
    );

    const accountRank = validPlan
        ? DOCS_PLAN_RANK[rawPlan]
        : DOCS_PLAN_RANK.free;

    // Admin luôn có toàn quyền.
    if (user.isAdmin === true) {
        return {
            plan: validPlan ? rawPlan : "free",
            rank: DOCS_PLAN_RANK.vip,
            isAdmin: true,
            isGuest: false
        };
    }

    // Kiểm tra Trial theo Feature hiện có.
    const [hasProAccess, hasVipAccess] = await Promise.all([
        canAccessFeature(user, "proMode"),
        canAccessFeature(user, "vipMode")
    ]);

    let effectiveRank = accountRank;

    if (hasProAccess) {
        effectiveRank = Math.max(
            effectiveRank,
            DOCS_PLAN_RANK.pro
        );
    }

    if (hasVipAccess) {
        effectiveRank = Math.max(
            effectiveRank,
            DOCS_PLAN_RANK.vip
        );
    }

    const effectivePlan = Object.keys(DOCS_PLAN_RANK)
        .find(key => DOCS_PLAN_RANK[key] === effectiveRank);

    return {
        plan: effectivePlan || "free",
        rank: effectiveRank,
        isAdmin: false,
        isGuest: false
    };
}

/* =====================================================
   NORMALIZE CATEGORY SLUG
===================================================== */

function normalizeCategorySlug(slug) {

    return String(slug || "")
        .toLowerCase()
        .trim();
}

/* =====================================================
   CHECK ADMIN CATEGORY
===================================================== */

function isAdminCategory(category) {

    const slug = normalizeCategorySlug(category?.slug);

    return ADMIN_CATEGORY_SLUGS.includes(slug);
}

/* =====================================================
   FETCH WORDPRESS CATEGORIES
===================================================== */

async function fetchDocsCategoriesFromWordPress() {

    const response = await fetch(
        `${WP_API_URL}/categories?per_page=100`
    );

    if (!response.ok) {
        throw new Error(
            `WORDPRESS CATEGORY ERROR: ${response.status}`
        );
    }

    const data = await response.json();

    if (!Array.isArray(data)) {
        throw new Error(
            "INVALID WORDPRESS CATEGORY RESPONSE"
        );
    }

    return data;
}

/* =====================================================
   GET CACHED WORDPRESS CATEGORIES

   - Fresh cache: return immediately.
   - Stale cache: return immediately and refresh in background.
   - No usable cache: wait for WordPress response.
===================================================== */

async function getDocsCategories() {

    const now = Date.now();

    if (
        Array.isArray(wpCategoriesCache.data) &&
        now < wpCategoriesCache.expiresAt
    ) {
        return wpCategoriesCache.data;
    }

    if (
        Array.isArray(wpCategoriesCache.data) &&
        now < wpCategoriesCache.staleUntil
    ) {

        if (!wpCategoriesRequest) {

            wpCategoriesRequest = (async () => {

                try {

                    const data =
                        await fetchDocsCategoriesFromWordPress();

                    const fetchedAt = Date.now();

                    wpCategoriesCache = {
                        data,
                        expiresAt:
                            fetchedAt + DOCS_CATEGORY_CACHE_TTL,
                        staleUntil:
                            fetchedAt +
                            DOCS_CATEGORY_CACHE_TTL +
                            DOCS_STALE_CACHE_TTL
                    };

                } catch (error) {

                    console.error(
                        "DOCS CATEGORY CACHE REFRESH ERROR:",
                        error
                    );

                } finally {

                    wpCategoriesRequest = null;

                }

            })();

        }

        return wpCategoriesCache.data;
    }

    if (!wpCategoriesRequest) {

        wpCategoriesRequest = (async () => {

            try {

                const data =
                    await fetchDocsCategoriesFromWordPress();

                const fetchedAt = Date.now();

                wpCategoriesCache = {
                    data,
                    expiresAt:
                        fetchedAt + DOCS_CATEGORY_CACHE_TTL,
                    staleUntil:
                        fetchedAt +
                        DOCS_CATEGORY_CACHE_TTL +
                        DOCS_STALE_CACHE_TTL
                };

                return data;

            } finally {

                wpCategoriesRequest = null;

            }

        })();

    }

    return wpCategoriesRequest;
}

/* =====================================================
   GET CATEGORY MAP
===================================================== */

async function getDocsCategoryMap() {

    const categories = await getDocsCategories();

    return new Map(
        categories.map(category => [
            Number(category.id),
            normalizeCategorySlug(category.slug)
        ])
    );
}

/* =====================================================
   GET POST CATEGORY SLUGS
===================================================== */

function getDocsPostSlugs(post, categoryMap) {

    return (post.categories || [])
        .map(id => categoryMap.get(Number(id)))
        .filter(Boolean);
}

/* =====================================================
   CHECK POST PERMISSION

   Category rules:
   - admin-only / admin_only: Admin only.
   - vip: VIP and Admin.
   - pro: PRO, VIP and Admin.
   - no restricted category: FREE.

   If a post has both PRO and VIP categories,
   VIP is the required level.

   Unknown categories do not grant additional access.
===================================================== */

function canViewDocsPost(post, categoryMap, access) {

    const slugs = getDocsPostSlugs(post, categoryMap);

    if (access.isAdmin) {
        return true;
    }

    if (
        slugs.includes("admin-only") ||
        slugs.includes("admin_only")
    ) {
        return false;
    }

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

    return access.rank >= requiredRank;
}

/* =====================================================
   CHECK POST LIST PERMISSION

   - Guest / FREE / PRO / VIP:
     Được nhìn thấy bài FREE / PRO / VIP.
   - Admin:
     Được nhìn thấy tất cả bài viết.
   - Admin-only:
     Chỉ Admin được nhìn thấy.
   - Không quyết định quyền đọc nội dung.
===================================================== */

function canListDocsPost(post, categoryMap, access) {

    if (access.isAdmin) {
        return true;
    }

    const slugs = getDocsPostSlugs(post, categoryMap);

    // Ẩn bài viết thuộc danh mục Admin-only.
    if (
        slugs.includes("admin-only") ||
        slugs.includes("admin_only")
    ) {
        return false;
    }

    // Bài FREE / PRO / VIP đều xuất hiện trong danh sách.
    return true;
}

/* =====================================================
   FETCH WORDPRESS POSTS
===================================================== */

async function fetchDocsPostsFromWordPress() {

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
            throw new Error(
                "INVALID WORDPRESS POSTS RESPONSE"
            );
        }

        allPosts.push(...posts);

        totalPages = Number(
            response.headers.get("X-WP-TotalPages") || 1
        );

        page++;

    } while (page <= totalPages);

    console.log(
        "DOCS POSTS CACHE REFRESHED:",
        allPosts.length
    );

    return allPosts;
}

/* =====================================================
   GET CACHED WORDPRESS POSTS

   Cache is shared across all users.
   Permission filtering happens AFTER retrieving cache.
===================================================== */

async function fetchDocsPosts() {

    const now = Date.now();

    if (
        Array.isArray(wpPostsCache.data) &&
        now < wpPostsCache.expiresAt
    ) {
        return wpPostsCache.data;
    }

    if (
        Array.isArray(wpPostsCache.data) &&
        now < wpPostsCache.staleUntil
    ) {

        if (!wpPostsRequest) {

            wpPostsRequest = (async () => {

                try {

                    const data =
                        await fetchDocsPostsFromWordPress();

                    const fetchedAt = Date.now();

                    wpPostsCache = {
                        data,
                        expiresAt:
                            fetchedAt + DOCS_POSTS_CACHE_TTL,
                        staleUntil:
                            fetchedAt +
                            DOCS_POSTS_CACHE_TTL +
                            DOCS_STALE_CACHE_TTL
                    };

                } catch (error) {

                    console.error(
                        "DOCS POSTS CACHE REFRESH ERROR:",
                        error
                    );

                } finally {

                    wpPostsRequest = null;

                }

            })();

        }

        return wpPostsCache.data;
    }

    if (!wpPostsRequest) {

        wpPostsRequest = (async () => {

            try {

                const data =
                    await fetchDocsPostsFromWordPress();

                const fetchedAt = Date.now();

                wpPostsCache = {
                    data,
                    expiresAt:
                        fetchedAt + DOCS_POSTS_CACHE_TTL,
                    staleUntil:
                        fetchedAt +
                        DOCS_POSTS_CACHE_TTL +
                        DOCS_STALE_CACHE_TTL
                };

                return data;

            } finally {

                wpPostsRequest = null;

            }

        })();

    }

    return wpPostsRequest;
}

/* =====================================================
   ADMIN: GET ALL POSTS

   Strict authentication + Admin authorization.
===================================================== */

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

/* =====================================================
   USER: GET VISIBLE POSTS

   Guest: FREE only.
   FREE: FREE only.
   PRO: FREE + PRO.
   VIP: FREE + PRO + VIP.
   Admin: all posts.

   Restricted post content is not returned here.
   The same permission check is also enforced by
   /wp-posts/:id.
===================================================== */

/* =====================================================
   USER: GET LISTABLE POSTS

   Guest / FREE / PRO / VIP:
   - Hiển thị tiêu đề FREE, PRO, VIP.
   - Không trả nội dung bài viết.
   - Không trả excerpt có thể làm lộ nội dung trả phí.

   Admin:
   - Hiển thị tất cả bài viết.
===================================================== */

router.get(
    "/wp-posts",
    optionalAuth,
    async (req, res) => {

        try {

            const access = await getDocsUserAccess(req);

            const [posts, categoryMap] = await Promise.all([
                fetchDocsPosts(),
                getDocsCategoryMap()
            ]);

            const visiblePosts = posts
                .filter(post =>
                    canListDocsPost(post, categoryMap, access)
                )
                .map(post => {

                    const {
                        content,
                        excerpt,
                        ...metadata
                    } = post;

                    return metadata;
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

/* =====================================================
   USER: GET SINGLE POST

   Permission is checked BEFORE returning content.
===================================================== */

        router.get(
            "/wp-posts/:id",
            optionalAuth,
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

                    const access = await getDocsUserAccess(req);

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

                if (!canViewDocsPost(post, categoryMap, access)) {

            const slugs = getDocsPostSlugs(post, categoryMap);

            let requiredPlan = "free";

            if (slugs.includes("vip")) {
                requiredPlan = "vip";
            } else if (slugs.includes("pro")) {
                requiredPlan = "pro";
            }

            return res.status(403).json({
                error: "ACCESS_DENIED",
                requiredPlan,
                message: requiredPlan === "vip"
                    ? "Bạn cần nâng cấp VIP để xem bài viết này."
                    : "Bạn cần nâng cấp PRO để xem bài viết này."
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

/* =====================================================
   USER: GET VISIBLE CATEGORIES

   Guest and normal users:
   - Admin-only category is hidden.

   Admin:
   - All categories.
===================================================== */

router.get(
    "/wp-categories",
    optionalAuth,
    async (req, res) => {

        try {

            const categories = await getDocsCategories();

            const access = getDocsUserAccess(req);

            if (access.isAdmin) {
                return res.json(categories);
            }

            return res.json(
                categories.filter(category =>
                    !isAdminCategory(category)
                )
            );

        } catch (error) {

            console.error(
                "WP CATEGORIES ERROR:",
                error
            );

            const cachedCategories = wpCategoriesCache.data;

            if (
                Array.isArray(cachedCategories) &&
                Date.now() < wpCategoriesCache.staleUntil
            ) {

                const access = getDocsUserAccess(req);

                if (access.isAdmin) {
                    return res.json(cachedCategories);
                }

                return res.json(
                    cachedCategories.filter(category =>
                        !isAdminCategory(category)
                    )
                );
            }

            return res.status(502).json({
                error: "WORDPRESS_CATEGORY_API_ERROR"
            });
        }
    }
);

/* =====================================================
   USER: GET CURRENT DOCS ACCESS

   Guest:
   {
       plan: "free",
       isAdmin: false,
       isGuest: true
   }

   Authenticated:
   - Plan from auth middleware.
===================================================== */

router.get(
    "/wp-access",
    optionalAuth,
    async (req, res) => {

        try {
            const access = await getDocsUserAccess(req);

            return res.json({
                plan: access.plan,
                isAdmin: access.isAdmin,
                isGuest: access.isGuest
            });

        } catch (error) {
            console.error("WP ACCESS ERROR:", error);

            return res.status(500).json({
                error: "DOCS_ACCESS_CHECK_ERROR"
            });
        }
    }
);
/* =====================================================
   EXPORT ROUTER
===================================================== */

module.exports = router;
