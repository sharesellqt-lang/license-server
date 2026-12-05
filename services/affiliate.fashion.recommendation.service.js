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
    light_medium: ["light_medium", "medium"],
    medium: ["medium", "olive"],
    tan: ["tan", "warm"],
    dark: ["dark", "deep"]
};

function parseJson(value, fallback = []) {
    if (value === null || value === undefined || value === "") {
        return fallback;
    }

    if (Array.isArray(value)) return value;

    if (typeof value === "object") return value;

    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function normalize(value) {
    return String(value || "")
        .trim()
        .toLowerCase();
}

function overlap(left, right) {
    const a = new Set((left || []).map(normalize));
    const b = (right || []).map(normalize);

    return b.some(value => a.has(value));
}

function scoreMatch(profile, fashion) {
    let earned = 0;
    let possible = 0;

    const bodyShapes = parseJson(fashion.body_shapes);
    const skinTones = parseJson(fashion.skin_tones);
    const styles = parseJson(fashion.styles);
    const colors = parseJson(fashion.colors);

    // BODY SHAPE + FIT
    if (
        profile.bodyShape &&
        (bodyShapes.length || fashion.fit_type)
    ) {
        possible += WEIGHTS.body;

        const aliases = BODY_ALIASES[profile.bodyShape] || [
            profile.bodyShape
        ];

        if (bodyShapes.length && overlap(bodyShapes, aliases)) {
            earned += WEIGHTS.body;
        } else if (fashion.fit_type) {
            const fit = normalize(fashion.fit_type);

            if (
                profile.bodyShape === "thin" &&
                ["regular", "oversized"].includes(fit)
            ) {
                earned += WEIGHTS.body * 0.65;
            } else if (
                profile.bodyShape === "normal" &&
                ["regular", "slim"].includes(fit)
            ) {
                earned += WEIGHTS.body * 0.8;
            } else if (
                profile.bodyShape === "heavy" &&
                ["regular", "oversized"].includes(fit)
            ) {
                earned += WEIGHTS.body * 0.65;
            }
        }
    }

    // HEIGHT
    if (
        profile.heightCm &&
        (
            fashion.height_min_cm !== null ||
            fashion.height_max_cm !== null
        )
    ) {
        possible += WEIGHTS.height;

        const height = Number(profile.heightCm);
        const min = Number(fashion.height_min_cm);
        const max = Number(fashion.height_max_cm);

        if (
            (!Number.isFinite(min) || height >= min) &&
            (!Number.isFinite(max) || height <= max)
        ) {
            earned += WEIGHTS.height;
        }
    }

    // SKIN TONE
    if (
        profile.skinTone &&
        (skinTones.length || colors.length)
    ) {
        possible += WEIGHTS.skin;

        const aliases = SKIN_ALIASES[profile.skinTone] || [
            profile.skinTone
        ];

        if (skinTones.length && overlap(skinTones, aliases)) {
            earned += WEIGHTS.skin;
        } else if (colors.length) {
            const warmTones = [
                "brown", "beige", "green", "red"
            ];

            const coolTones = [
                "blue", "gray", "black", "white"
            ];

            const colorSet = colors.map(normalize);

            if (
                ["tan", "dark"].includes(profile.skinTone) &&
                colorSet.some(color => warmTones.includes(color))
            ) {
                earned += WEIGHTS.skin * 0.45;
            } else if (
                colorSet.some(color => coolTones.includes(color))
            ) {
                earned += WEIGHTS.skin * 0.45;
            }
        }
    }

    // STYLE
    if (profile.styles?.length && styles.length) {
        possible += WEIGHTS.style;

        if (overlap(styles, profile.styles)) {
            earned += WEIGHTS.style;
        }
    }

    // GENDER
    if (profile.gender && fashion.target_gender) {
        possible += WEIGHTS.gender;

        const target = normalize(fashion.target_gender);
        const gender = normalize(profile.gender);

        if (target === "unisex" || target === gender) {
            earned += WEIGHTS.gender;
        }
    }

    return {
        score: possible
            ? Math.round(earned / possible * 100)
            : 0,
        matchedWeight: earned,
        availableWeight: possible
    };
}

function explainMatch(profile, fashion) {
    const reasons = [];

    const bodyShapes = parseJson(fashion.body_shapes);
    const skinTones = parseJson(fashion.skin_tones);
    const styles = parseJson(fashion.styles);

    if (
        profile.bodyShape &&
        (
            overlap(
                bodyShapes,
                BODY_ALIASES[profile.bodyShape] || [
                    profile.bodyShape
                ]
            ) ||
            fashion.fit_type
        )
    ) {
        reasons.push("Có thông tin kiểu dáng liên quan đến vóc dáng");
    }

    if (
        profile.heightCm &&
        (
            fashion.height_min_cm !== null ||
            fashion.height_max_cm !== null
        )
    ) {
        reasons.push("Có thông tin chiều cao phù hợp");
    }

    if (
        profile.skinTone &&
        (
            overlap(
                skinTones,
                SKIN_ALIASES[profile.skinTone] || [
                    profile.skinTone
                ]
            ) ||
            parseJson(fashion.colors).length
        )
    ) {
        reasons.push("Có thông tin màu sắc liên quan đến tông da");
    }

    if (overlap(styles, profile.styles || [])) {
        reasons.push("Phù hợp phong cách yêu thích");
    }

    if (
        fashion.target_gender === "unisex" ||
        fashion.target_gender === profile.gender
    ) {
        reasons.push("Phù hợp giới tính mục tiêu");
    }

    return reasons;
}

function normalizeProfile(input = {}) {
    const heightCm = Number(input.heightCm);

    return {
        heightCm:
            Number.isFinite(heightCm) &&
            heightCm >= 100 &&
            heightCm <= 230
                ? heightCm
                : null,

        weightKg: null,

        bodyShape: [
            "thin",
            "normal",
            "heavy"
        ].includes(input.bodyShape)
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

        gender: [
            "male",
            "female"
        ].includes(input.gender)
            ? input.gender
            : null,

        styles: Array.isArray(input.styles)
            ? input.styles
                .map(normalize)
                .filter(Boolean)
                .slice(0, 10)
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
            match_coverage: match.availableWeight
                ? Math.round(
                    match.availableWeight /
                    Object.values(WEIGHTS).reduce(
                        (sum, value) => sum + value,
                        0
                    ) * 100
                )
                : 0,
            match_reasons: explainMatch(profile, row)
        };
    });

    results.sort((a, b) => {
        if (b.match_score !== a.match_score) {
            return b.match_score - a.match_score;
        }

        return Number(b.confidence_score || 0) -
            Number(a.confidence_score || 0);
    });

    return {
        profile,
        total: results.length,
        products: results.slice(0, limit)
    };
}

module.exports = {
    WEIGHTS,
    normalizeProfile,
    scoreMatch,
    getRecommendations
};