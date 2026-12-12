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

/* =====================================================
   DOCS CACHE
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
/* =====================================================
   GET CACHED WORDPRESS CATEGORIES
===================================================== */

async function getDocsCategories() {

    const now = Date.now();

    // Cache còn hạn
    if (
        Array.isArray(wpCategoriesCache.data) &&
        now < wpCategoriesCache.expiresAt
    ) {
        return wpCategoriesCache.data;
    }

    // Cache hết hạn nhưng vẫn còn dữ liệu cũ:
    // Trả dữ liệu cũ ngay, đồng thời cập nhật nền.
    if (
        Array.isArray(wpCategoriesCache.data) &&
        now < wpCategoriesCache.staleUntil
    ) {

        if (!wpCategoriesRequest) {

            wpCategoriesRequest = (async () => {

                try {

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

                    const fetchedAt = Date.now();

                    wpCategoriesCache = {
                        data,
                        expiresAt: fetchedAt + DOCS_CATEGORY_CACHE_TTL,
                        staleUntil: fetchedAt +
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

    // Chưa có cache: bắt buộc tải WordPress
    if (!wpCategoriesRequest) {

        wpCategoriesRequest = (async () => {

            try {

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

                const fetchedAt = Date.now();

                wpCategoriesCache = {
                    data,
                    expiresAt: fetchedAt + DOCS_CATEGORY_CACHE_TTL,
                    staleUntil: fetchedAt +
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
   FETCH WORDPRESS CATEGORY MAP FROM CACHE
===================================================== */

async function getDocsCategoryMap() {

    const categories = await getDocsCategories();

    return new Map(
        categories.map(category => [
            Number(category.id),
            String(category.slug || "").toLowerCase().trim()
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
===================================================== */

async function fetchDocsPosts() {

    const now = Date.now();

    // Cache còn hạn
    if (
        Array.isArray(wpPostsCache.data) &&
        now < wpPostsCache.expiresAt
    ) {
        return wpPostsCache.data;
    }

    // Cache cũ vẫn còn sử dụng được:
    // Trả ngay, cập nhật WordPress ở nền.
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
                        expiresAt: fetchedAt + DOCS_POSTS_CACHE_TTL,
                        staleUntil: fetchedAt +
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

    // Chưa có cache: tải dữ liệu lần đầu
    if (!wpPostsRequest) {

        wpPostsRequest = (async () => {

            try {

                const data =
                    await fetchDocsPostsFromWordPress();

                const fetchedAt = Date.now();

                wpPostsCache = {
                    data,
                    expiresAt: fetchedAt + DOCS_POSTS_CACHE_TTL,
                    staleUntil: fetchedAt +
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

            const now = Date.now();

            /* =====================================================
               1. LẤY DANH MỤC TỪ CACHE
            ====================================================== */

            let categories = wpCategoriesCache.data;

            // Cache còn hạn: trả dữ liệu ngay, không gọi WordPress
            if (
                Array.isArray(categories) &&
                now < wpCategoriesCache.expiresAt
            ) {

                const access = getDocsUserAccess(req);

                if (access.isAdmin) {
                    return res.json(categories);
                }

                return res.json(
                    categories.filter(category => {

                        const slug = String(category.slug || "")
                            .toLowerCase()
                            .trim();

                        return ![
                            "admin-only",
                            "admin_only"
                        ].includes(slug);

                    })
                );
            }

            /* =====================================================
               2. CACHE HẾT HẠN - CHỈ GỌI WORDPRESS MỘT LẦN
            ====================================================== */

            if (!wpCategoriesRequest) {

                wpCategoriesRequest = (async () => {

                    try {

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

                        // Cập nhật cache
                        const fetchedAt = Date.now();

                        wpCategoriesCache = {
                            data,
                            expiresAt: fetchedAt + WP_CATEGORIES_CACHE_TTL,
                            staleUntil: fetchedAt +
                                WP_CATEGORIES_CACHE_TTL +
                                WP_CATEGORIES_STALE_TTL
                        };

                        return data;

                    } finally {

                        wpCategoriesRequest = null;

                    }

                })();

            }

            categories = await wpCategoriesRequest;

            /* =====================================================
               3. LỌC QUYỀN THEO TÀI KHOẢN
            ====================================================== */

            const access = getDocsUserAccess(req);

            if (access.isAdmin) {
                return res.json(categories);
            }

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

            /* =====================================================
               4. WORDPRESS LỖI - DÙNG CACHE CŨ NẾU CÒN
            ====================================================== */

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
                    cachedCategories.filter(category => {

                        const slug = String(category.slug || "")
                            .toLowerCase()
                            .trim();

                        return ![
                            "admin-only",
                            "admin_only"
                        ].includes(slug);

                    })
                );
            }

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