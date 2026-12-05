
"use strict";

const db = require("../db");

const WEIGHTS = {
    body: 25,
    height: 20,
    skin: 20,
    style: 20,
    gender: 15
};

const BODY_ALIASES = {
    thin: ["thin", "slim"],
    normal: ["normal", "regular"],
    heavy: ["heavy", "plus_size", "curvy"]
};

const SKIN_ALIASES = {
    fair: ["fair", "light"],
    light_medium: ["light_medium"],
    medium: ["medium", "olive"],
    tan: ["tan", "warm"],
    dark: ["dark", "deep"]
};

function parseJson(value, fallback = []) {
    if (!value) return fallback;
    if (Array.isArray(value)) return value;
    if (typeof value === "object") return value;

    try {
        const result = JSON.parse(value);
        return Array.isArray(result) ? result : fallback;
    } catch {
        return fallback;
    }
}

function normalize(value) {
    return String(value || "").trim().toLowerCase();
}

function overlap(left, right) {
    const a = new Set((left || []).map(normalize));
    return (right || []).some(value => a.has(normalize(value)));
}

function scoreMatch(profile, fashion) {
    let earned = 0;
    let possible = 0;
    const reasons = [];
    const mismatches = [];

    const bodyShapes = parseJson(fashion.body_shapes);
    const skinTones = parseJson(fashion.skin_tones);
    const styles = parseJson(fashion.styles);
    const colors = parseJson(fashion.colors);

    // BODY SHAPE
    if (profile.bodyShape) {
        const aliases = BODY_ALIASES[profile.bodyShape] || [];

        if (bodyShapes.length) {
            possible += WEIGHTS.body;

            if (overlap(bodyShapes, aliases)) {
                earned += WEIGHTS.body;
                reasons.push("Phù hợp vóc dáng");
            } else {
                mismatches.push("Chưa phù hợp vóc dáng");
            }
        } else if (fashion.fit_type) {
            const fit = normalize(fashion.fit_type);
            possible += WEIGHTS.body;

            const compatible = {
                thin: ["regular", "oversized"],
                normal: ["regular", "slim", "oversized"],
                heavy: ["regular", "oversized", "plus_size"]
            };

            if ((compatible[profile.bodyShape] || []).includes(fit)) {
                earned += WEIGHTS.body * 0.7;
                reasons.push("Kiểu dáng tương đối phù hợp vóc dáng");
            } else {
                mismatches.push("Kiểu dáng có thể không phù hợp");
            }
        }
    }

    // HEIGHT
    if (profile.heightCm) {
        const hasMin = fashion.height_min_cm !== null &&
            fashion.height_min_cm !== undefined;

        const hasMax = fashion.height_max_cm !== null &&
            fashion.height_max_cm !== undefined;

        if (hasMin || hasMax) {
            possible += WEIGHTS.height;

            const height = profile.heightCm;
            const min = hasMin ? Number(fashion.height_min_cm) : -Infinity;
            const max = hasMax ? Number(fashion.height_max_cm) : Infinity;

            if (height >= min && height <= max) {
                earned += WEIGHTS.height;
                reasons.push("Phù hợp chiều cao");
            } else {
                mismatches.push("Không nằm trong khoảng chiều cao đề xuất");
            }
        }
    }

    // SKIN TONE
    if (profile.skinTone) {
        if (skinTones.length) {
            possible += WEIGHTS.skin;

            const aliases = SKIN_ALIASES[profile.skinTone] || [];

            if (overlap(skinTones, aliases)) {
                earned += WEIGHTS.skin;
                reasons.push("Phù hợp tông da");
            } else {
                mismatches.push("Tông màu chưa phù hợp");
            }
        } else if (colors.length) {
            possible += WEIGHTS.skin;

            const warmTones = ["brown", "beige", "green", "red"];
            const coolTones = ["blue", "gray", "grey", "black", "white"];

            const colorSet = colors.map(normalize);

            const compatible =
                ["tan", "dark"].includes(profile.skinTone)
                    ? colorSet.some(color => warmTones.includes(color))
                    : colorSet.some(color => coolTones.includes(color));

            if (compatible) {
                earned += WEIGHTS.skin * 0.45;
                reasons.push("Màu sắc có thể phù hợp tông da");
            } else {
                mismatches.push("Màu sắc chưa có dấu hiệu phù hợp tông da");
            }
        }
    }

    // STYLE
    if (profile.styles.length && styles.length) {
        possible += WEIGHTS.style;

        if (overlap(styles, profile.styles)) {
            earned += WEIGHTS.style;
            reasons.push("Phù hợp phong cách yêu thích");
        } else {
            mismatches.push("Không trùng phong cách yêu thích");
        }
    }

    // GENDER
    if (profile.gender && fashion.target_gender) {
        const target = normalize(fashion.target_gender);

        if (target !== "unknown") {
            possible += WEIGHTS.gender;

            if (target === "unisex" || target === profile.gender) {
                earned += WEIGHTS.gender;
                reasons.push("Phù hợp giới tính mục tiêu");
            } else {
                mismatches.push("Không phù hợp giới tính mục tiêu");
            }
        }
    }

    const score = possible
        ? Math.round(earned / possible * 100)
        : 0;

    const coverage = Math.round(
        possible / Object.values(WEIGHTS).reduce((a, b) => a + b, 0) * 100
    );

    return {
        score,
        coverage,
        matchedWeight: earned,
        availableWeight: possible,
        reasons,
        mismatches
    };
}

function normalizeProfile(input = {}) {
    const height = Number(input.heightCm);

    return {
        heightCm:
            Number.isFinite(height) && height >= 100 && height <= 230
                ? height
                : null,

        bodyShape: ["thin", "normal", "heavy"].includes(input.bodyShape)
            ? input.bodyShape
            : null,

        skinTone: [
            "fair",
            "light_medium",
            "medium",
            "tan",
            "dark"
        ].includes(input.skinTone)
            ? input.skinTone
            : null,

        gender: ["male", "female"].includes(input.gender)
            ? input.gender
            : null,

        styles: Array.isArray(input.styles)
            ? input.styles.map(normalize).filter(Boolean).slice(0, 10)
            : []
    };
}

async function getRecommendations(input = {}, options = {}) {
    const profile = normalizeProfile(input);

    const limit = Math.min(
        Math.max(Number(options.limit) || 20, 1),
        100
    );

    const [rows] = await db.query(
        `SELECT
            p.id,
            p.product_id,
            p.sku_id,
            p.title,
            p.short_description,
            p.price,
            p.currency,
            p.image_url,
            p.affiliate_link,
            p.final_url,
            p.category_id,

            f.garment_type,
            f.target_gender,
            f.fit_type,
            f.material,
            f.colors,
            f.styles,
            f.body_shapes,
            f.skin_tones,
            f.sizes,
            f.height_min_cm,
            f.height_max_cm,
            f.weight_min_kg,
            f.weight_max_kg,
            f.confidence_score,
            f.analysis_status,
            f.review_status

         FROM affiliate_products p
         INNER JOIN affiliate_product_fashion f
            ON f.affiliate_product_id = p.id

         WHERE p.status = 'active'
           AND f.analysis_status IN ('completed', 'partial')

         ORDER BY p.id DESC
         LIMIT 2000`
    );

    const results = rows.map(row => {
        const match = scoreMatch(profile, row);

        return {
            ...row,
            match_score: match.score,
            match_coverage: match.coverage,
            match_reasons: match.reasons,
            match_mismatches: match.mismatches
        };
    });

    const filtered = results.filter(item =>
        item.match_score > 0 &&
        item.match_coverage > 0
    );

    filtered.sort((a, b) => {
        if (b.match_score !== a.match_score) {
            return b.match_score - a.match_score;
        }

        if (b.match_coverage !== a.match_coverage) {
            return b.match_coverage - a.match_coverage;
        }

        return Number(b.confidence_score || 0) -
            Number(a.confidence_score || 0);
    });

    return {
        profile,
        total: filtered.length,
        products: filtered.slice(0, limit)
    };
}

module.exports = {
    WEIGHTS,
    normalizeProfile,
    scoreMatch,
    getRecommendations
};
