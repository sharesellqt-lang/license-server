
"use strict";

const db = require("../db");

const WEIGHTS = {
    body: 20,
    height: 15,
    weight: 15,
    skin: 15,
    style: 20,
    gender: 15
};

const TOTAL_WEIGHT = 100;

const BODY_ALIASES = {
    very_thin: [
        "very_thin",
        "very slim",
        "very_thin_body",
        "rat_gay",
        "rất gầy",
        "rất gầy"
    ],
    thin: [
        "thin",
        "slim",
        "skinny",
        "gay",
        "gầy"
    ],
    normal: [
        "normal",
        "regular",
        "average",
        "can_doi",
        "cân đối"
    ],
    curvy: [
        "curvy",
        "full_figured",
        "day_dan",
        "đầy đặn"
    ],
    heavy: [
        "heavy",
        "plus_size",
        "mũm mĩm",
        "mum mim"
    ]
};

const SKIN_ALIASES = {
    fair: ["fair", "light"],
    light_medium: ["light_medium"],
    medium: ["medium", "olive"],
    tan: ["tan", "warm"],
    dark: ["dark", "deep"]
};

const BODY_SHAPE_VALUES = [
    "very_thin",
    "thin",
    "normal",
    "curvy",
    "heavy"
];

function parseJson(value, fallback = []) {
    if (
        value === null ||
        value === undefined ||
        value === ""
    ) {
        return fallback;
    }

    if (Array.isArray(value)) {
        return value;
    }

    if (typeof value === "object") {
        return fallback;
    }

    try {
        const parsed = JSON.parse(value);

        if (Array.isArray(parsed)) {
            return parsed;
        }

        return fallback;
    } catch {
        if (typeof value === "string") {
            return value
                .split(/[,;|]/)
                .map(item => item.trim())
                .filter(Boolean);
        }

        return fallback;
    }
}

function normalize(value) {
    return String(value || "")
        .trim()
        .toLowerCase();
}

function overlap(left, right) {
    const a = new Set(
        (left || []).map(normalize)
    );

    return (right || []).some(value =>
        a.has(normalize(value))
    );
}

function hasValue(value) {
    return (
        value !== null &&
        value !== undefined &&
        value !== ""
    );
}

function addCriterion(
    details,
    key,
    label,
    status,
    points,
    reason = ""
) {
    details.push({
        key,
        label,
        status,
        weight: WEIGHTS[key],
        points: Math.round(points * 100) / 100,
        reason
    });
}

function getNumericRange(minValue, maxValue) {
    const hasMin = hasValue(minValue);
    const hasMax = hasValue(maxValue);

    if (!hasMin && !hasMax) {
        return null;
    }

    const min = hasMin
        ? Number(minValue)
        : -Infinity;

    const max = hasMax
        ? Number(maxValue)
        : Infinity;

    if (
        (hasMin && !Number.isFinite(min)) ||
        (hasMax && !Number.isFinite(max)) ||
        min > max
    ) {
        return null;
    }

    return { min, max };
}

function scoreMatch(profile, fashion) {
    let earned = 0;
    let available = 0;

    const details = [];

    const bodyShapes = parseJson(fashion.body_shapes);
    const skinTones = parseJson(fashion.skin_tones);
    const styles = parseJson(fashion.styles);
    const colors = parseJson(fashion.colors);

    // 1. BODY SHAPE
    if (!profile.bodyShape) {
        addCriterion(
            details,
            "body",
            "Dáng người",
            "not_provided",
            0,
            "Người mua chưa cung cấp dáng người"
        );
    } else {
        const aliases =
            BODY_ALIASES[profile.bodyShape] || [];

        let matched = false;
        let hasData = false;
        let points = 0;
        let reason = "";

        if (bodyShapes.length) {
            hasData = true;

            if (overlap(bodyShapes, aliases)) {
                matched = true;
                points = WEIGHTS.body;
                reason = "Dáng người phù hợp";
            } else {
                reason =
                    "Dáng người không nằm trong nhóm phù hợp";
            }
        } else if (hasValue(fashion.fit_type)) {
            hasData = true;

            const fit = normalize(fashion.fit_type);

            const compatible = {
                very_thin: [
                    "slim",
                    "regular",
                    "oversized"
                ],
                thin: [
                    "slim",
                    "regular",
                    "oversized"
                ],
                normal: [
                    "regular",
                    "slim",
                    "oversized"
                ],
                curvy: [
                    "regular",
                    "oversized",
                    "plus_size"
                ],
                heavy: [
                    "regular",
                    "oversized",
                    "plus_size"
                ]
            };

            if (
                (compatible[profile.bodyShape] || [])
                    .includes(fit)
            ) {
                matched = true;
                points = WEIGHTS.body * 0.7;
                reason =
                    "Kiểu dáng tương đối phù hợp vóc dáng";
            } else {
                reason = "Kiểu dáng chưa phù hợp vóc dáng";
            }
        }

        if (hasData) {
            available += WEIGHTS.body;
            earned += points;
        }

        addCriterion(
            details,
            "body",
            "Dáng người",
            !hasData
                ? "unknown"
                : matched
                    ? "matched"
                    : "mismatched",
            points,
            hasData
                ? reason
                : "Sản phẩm chưa có dữ liệu dáng người hoặc kiểu dáng"
        );
    }

    // 2. HEIGHT
    if (!profile.heightCm) {
        addCriterion(
            details,
            "height",
            "Chiều cao",
            "not_provided",
            0,
            "Người mua chưa cung cấp chiều cao"
        );
    } else {
        const range = getNumericRange(
            fashion.height_min_cm,
            fashion.height_max_cm
        );

        if (!range) {
            addCriterion(
                details,
                "height",
                "Chiều cao",
                "unknown",
                0,
                "Sản phẩm chưa có khoảng chiều cao đề xuất"
            );
        } else {
            available += WEIGHTS.height;

            const matched =
                profile.heightCm >= range.min &&
                profile.heightCm <= range.max;

            const points = matched
                ? WEIGHTS.height
                : 0;

            earned += points;

            addCriterion(
                details,
                "height",
                "Chiều cao",
                matched ? "matched" : "mismatched",
                points,
                matched
                    ? "Chiều cao nằm trong khoảng đề xuất"
                    : "Chiều cao nằm ngoài khoảng đề xuất"
            );
        }
    }

    // 3. WEIGHT
    if (!profile.weightKg) {
        addCriterion(
            details,
            "weight",
            "Cân nặng",
            "not_provided",
            0,
            "Người mua chưa cung cấp cân nặng"
        );
    } else {
        const range = getNumericRange(
            fashion.weight_min_kg,
            fashion.weight_max_kg
        );

        if (!range) {
            addCriterion(
                details,
                "weight",
                "Cân nặng",
                "unknown",
                0,
                "Sản phẩm chưa có khoảng cân nặng đề xuất"
            );
        } else {
            available += WEIGHTS.weight;

            const matched =
                profile.weightKg >= range.min &&
                profile.weightKg <= range.max;

            const points = matched
                ? WEIGHTS.weight
                : 0;

            earned += points;

            let reason;

            if (matched) {
                reason =
                    "Cân nặng nằm trong khoảng đề xuất";
            } else {
                reason =
                    "Cân nặng nằm ngoài khoảng đề xuất";
            }

            addCriterion(
                details,
                "weight",
                "Cân nặng",
                matched ? "matched" : "mismatched",
                points,
                reason
            );
        }
    }

    // 4. SKIN TONE
    if (!profile.skinTone) {
        addCriterion(
            details,
            "skin",
            "Tông da",
            "not_provided",
            0,
            "Người mua chưa cung cấp tông da"
        );
    } else {
        let hasData = false;
        let matched = false;
        let points = 0;
        let reason = "";

        if (skinTones.length) {
            hasData = true;

            const aliases =
                SKIN_ALIASES[profile.skinTone] || [];

            if (overlap(skinTones, aliases)) {
                matched = true;
                points = WEIGHTS.skin;
                reason = "Tông da phù hợp";
            } else {
                reason =
                    "Tông da không nằm trong nhóm phù hợp";
            }
        } else if (colors.length) {
            hasData = true;

            const warmTones = [
                "brown",
                "beige",
                "green",
                "red"
            ];

            const coolTones = [
                "blue",
                "gray",
                "grey",
                "black",
                "white"
            ];

            const colorSet = colors.map(normalize);

            const compatible =
                ["tan", "dark"].includes(profile.skinTone)
                    ? colorSet.some(color =>
                        warmTones.includes(color)
                    )
                    : colorSet.some(color =>
                        coolTones.includes(color)
                    );

            if (compatible) {
                matched = true;
                points = WEIGHTS.skin * 0.45;
                reason =
                    "Màu sắc có thể phù hợp tông da";
            } else {
                reason =
                    "Màu sắc chưa có dấu hiệu phù hợp tông da";
            }
        }

        if (hasData) {
            available += WEIGHTS.skin;
            earned += points;
        }

        addCriterion(
            details,
            "skin",
            "Tông da",
            !hasData
                ? "unknown"
                : matched
                    ? "matched"
                    : "mismatched",
            points,
            hasData
                ? reason
                : "Sản phẩm chưa có dữ liệu màu sắc"
        );
    }

    // 5. STYLE
    if (!profile.styles.length) {
        addCriterion(
            details,
            "style",
            "Phong cách",
            "not_provided",
            0,
            "Người mua chưa chọn phong cách"
        );
    } else if (!styles.length) {
        addCriterion(
            details,
            "style",
            "Phong cách",
            "unknown",
            0,
            "Sản phẩm chưa có dữ liệu phong cách"
        );
    } else {
        available += WEIGHTS.style;

        const matched = overlap(
            styles,
            profile.styles
        );

        const points = matched
            ? WEIGHTS.style
            : 0;

        earned += points;

        addCriterion(
            details,
            "style",
            "Phong cách",
            matched ? "matched" : "mismatched",
            points,
            matched
                ? "Phù hợp phong cách yêu thích"
                : "Không trùng phong cách yêu thích"
        );
    }

    // 6. GENDER
    if (!profile.gender) {
        addCriterion(
            details,
            "gender",
            "Giới tính",
            "not_provided",
            0,
            "Người mua chưa chọn giới tính"
        );
    } else {
        const target = normalize(fashion.target_gender);

        if (!target || target === "unknown") {
            addCriterion(
                details,
                "gender",
                "Giới tính",
                "unknown",
                0,
                "Sản phẩm chưa có dữ liệu giới tính mục tiêu"
            );
        } else {
            available += WEIGHTS.gender;

            const normalizedTarget = {
                "nam": "male",
                "nữ": "female",
                "nu": "female",
                "men": "male",
                "women": "female"
            }[target] || target;

            const matched =
                normalizedTarget === "unisex" ||
                normalizedTarget === profile.gender;

            const points = matched
                ? WEIGHTS.gender
                : 0;

            earned += points;

            addCriterion(
                details,
                "gender",
                "Giới tính",
                matched ? "matched" : "mismatched",
                points,
                matched
                    ? "Phù hợp giới tính mục tiêu"
                    : "Không phù hợp giới tính mục tiêu"
            );
        }
    }

    // Điểm luôn tính trên tổng trọng số 100.
    const score = Math.round(earned);

    // Coverage phản ánh lượng dữ liệu có thể đánh giá.
    const coverage = Math.round(
        available / TOTAL_WEIGHT * 100
    );

    const reasons = details
        .filter(item => item.status === "matched")
        .map(item => item.reason);

    const mismatches = details
        .filter(item => item.status === "mismatched")
        .map(item => item.reason);

    const unknownCriteria = details
        .filter(item =>
            item.status === "unknown" ||
            item.status === "not_provided"
        )
        .map(item => item.label);

    return {
        score,
        coverage,
        matchedWeight: earned,
        availableWeight: available,
        reasons,
        mismatches,
        unknownCriteria,
        details
    };
}

function normalizeProfile(input = {}) {
    const height = Number(input.heightCm);
    const weight = Number(input.weightKg);

    return {
        heightCm:
            input.heightCm !== null &&
            input.heightCm !== undefined &&
            input.heightCm !== "" &&
            Number.isFinite(height) &&
            height >= 100 &&
            height <= 230
                ? height
                : null,

        weightKg:
            input.weightKg !== null &&
            input.weightKg !== undefined &&
            input.weightKg !== "" &&
            Number.isFinite(weight) &&
            weight >= 20 &&
            weight <= 250
                ? weight
                : null,

        bodyShape: BODY_SHAPE_VALUES.includes(
            input.bodyShape
        )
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

    const evaluated = rows.map(row => {
        const match = scoreMatch(profile, row);

        return {
            ...row,
            match_score: match.score,
            match_coverage: match.coverage,
            match_reasons: match.reasons,
            match_mismatches: match.mismatches,
            match_unknown_criteria: match.unknownCriteria,
            match_details: match.details
        };
    });

    // Chỉ đưa sản phẩm có ít nhất một tiêu chí
    // được xác minh phù hợp.
    const filtered = evaluated.filter(item =>
        item.match_score > 0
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
        evaluated: evaluated.length,
        products: filtered.slice(0, limit)
    };
}

module.exports = {
    WEIGHTS,
    normalizeProfile,
    scoreMatch,
    getRecommendations
};
