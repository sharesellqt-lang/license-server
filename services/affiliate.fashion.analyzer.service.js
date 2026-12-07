
"use strict";

const ANALYZER_VERSION = "fashion-rules-1.1.0";

const FIELD_NAMES = [
    "garment_type",
    "target_gender",
    "fit_type",
    "material",
    "colors",
    "styles",
    "body_shapes",
    "skin_tones",
    "sizes",
    "height_min_cm",
    "height_max_cm",
    "weight_min_kg",
    "weight_max_kg"
];

const ALLOWED_STYLES = [
    "casual",
    "minimalist",
    "sporty",
    "elegant",
    "streetwear",
    "vintage"
];


const GARMENT_STYLE_RULES = {
    outfit_set: ["casual", "elegant", "minimalist"],
    ao_dai: ["elegant", "vintage"],
    t_shirt: ["casual", "sporty", "streetwear"],
    shirt: ["casual", "elegant", "minimalist"],
    hoodie: ["streetwear", "sporty", "casual"],
    jacket: ["casual", "streetwear", "sporty"],
    sweater: ["casual", "minimalist", "elegant"],
    trousers: ["casual", "elegant", "minimalist"],
    jeans: ["casual", "streetwear", "vintage"],
    shorts: ["casual", "sporty", "streetwear"],
    dress: ["elegant", "casual", "vintage"],
    skirt: ["elegant", "casual", "vintage"],
    sleepwear: ["casual", "minimalist"],
    underwear: ["minimalist", "sporty"],
    religious_clothing: ["minimalist", "casual"],
    wedding_dress: ["elegant", "vintage"],
    kids_clothing: ["casual", "sporty"]
};

function inferStylesFromGarmentType(garmentType) {
    const type = String(garmentType || "")
        .trim()
        .toLowerCase();

    return GARMENT_STYLE_RULES[type]
        ? [...GARMENT_STYLE_RULES[type]]
        : [];
}

function cleanText(value) {
    return String(value ?? "")
        .normalize("NFC")
        .replace(/\s+/g, " ")
        .trim();
}

function includesAny(text, values) {
    return values.some(value => text.includes(value));
}

function unique(values) {
    return [...new Set(values.filter(Boolean))];
}

function analyzeProduct(product = {}) {
    const title = cleanText(product.title);

    const description = cleanText(
        product.short_description ||
        product.shortDescription ||
        product.description
    );

    const category = cleanText(
        product.category_name ||
        product.category ||
        product.categoryName
    );

    const text = `${title} ${category} ${description}`
        .toLocaleLowerCase("vi");

    const result = {
        garment_type: null,
        target_gender: null,
        fit_type: null,
        material: null,
        colors: [],
        styles: [],
        body_shapes: [],
        skin_tones: [],
        sizes: [],
        height_min_cm: null,
        height_max_cm: null,
        weight_min_kg: null,
        weight_max_kg: null
    };

    const confidence = {};
    const sources = {};

    function setField(field, value, score, source = "rule") {
        if (
            value === null ||
            value === undefined ||
            value === "" ||
            (Array.isArray(value) && !value.length)
        ) {
            return;
        }

        result[field] = value;
        confidence[field] = score;
        sources[field] = source;
    }

    // -----------------------------------------------------
    // GARMENT TYPE
    // -----------------------------------------------------

    const garmentRules = [
        {
            type: "baseball_cap",
            terms: [
                "baseball cap",
                "mũ lưỡi trai",
                "non luoi trai"
            ]
        },
        {
            type: "t_shirt",
            terms: [
                "t-shirt",
                "áo thun",
                "ao thun",
                "áo phông",
                "ao phong",
                "áo polo",
                "ao polo",
                "polo shirt",
                "polo"
            ]
        },
        {
            type: "shirt",
            terms: [
                "sơ mi",
                "so mi",
                "shirt"
            ]
        },
        {
            type: "hoodie",
            terms: [
                "hoodie",
                "áo hoodie"
            ]
        },
        {
            type: "jacket",
            terms: [
                "jacket",
                "áo khoác",
                "ao khoac"
            ]
        },
        {
            type: "jeans",
            terms: [
                "jeans",
                "quần jean",
                "quan jean"
            ]
        },
        {
            type: "shorts",
            terms: [
                "quần short",
                "quan short",
                "quần đùi",
                "quan dui",
                "shorts"
            ]
        },
        {
            type: "trousers",
            terms: [
                "quần dài",
                "quan dai",
                "trousers"
            ]
        },
        {
            type: "skirt",
            terms: [
                "chân váy",
                "chan vay",
                "váy ngắn",
                "vay ngan",
                "skirt"
            ]
        },
        {
            type: "dress",
            terms: [
                "đầm",
                "dam",
                "váy liền",
                "vay lien",
                "dress"
            ]
        },
        {
            type: "shoes",
            terms: [
                "giày",
                "giay",
                "sneaker",
                "shoes"
            ]
        },
        {
            type: "sandals",
            terms: [
                "sandal",
                "dép",
                "dep"
            ]
        },
        {
            type: "bag",
            terms: [
                "túi xách",
                "tui xach",
                "handbag",
                "backpack",
                "ba lô"
            ]
        }
    ];

    for (const rule of garmentRules) {
        if (includesAny(text, rule.terms)) {
            setField("garment_type", rule.type, 0.85);
            break;
        }
    }

    // -----------------------------------------------------
    // TARGET GENDER
    // -----------------------------------------------------

    const hasUnisex = includesAny(text, [
        "unisex",
        "nam nữ",
        "nam va nu",
        "cả nam và nữ",
        "ca nam va nu"
    ]);

    const hasFemale = includesAny(text, [
        "nữ",
        "nu ",
        "nữ giới",
        "nu gioi",
        "phái nữ",
        "phai nu",
        "women",
        "woman",
        "ladies",
        "female",
        "girl",
        "girls"
    ]);

    const hasMale = includesAny(text, [
        "nam giới",
        "nam gioi",
        "phái nam",
        "phai nam",
        "men",
        "man",
        "male",
        "boy",
        "boys"
    ]) || /(^|[\s,;])nam($|[\s,;.!?])/.test(text);

    if (hasUnisex || (hasFemale && hasMale)) {
        setField("target_gender", "unisex", 0.9);
    } else if (hasFemale) {
        setField("target_gender", "female", 0.8);
    } else if (hasMale) {
        setField("target_gender", "male", 0.8);
    }

    // -----------------------------------------------------
    // FIT TYPE
    // -----------------------------------------------------

    const fitRules = [
        [
            "oversized",
            [
                "oversize",
                "oversized",
                "form rộng",
                "form rong"
            ]
        ],
        [
            "slim",
            [
                "slim fit",
                "ôm body",
                "om body",
                "slim"
            ]
        ],
        [
            "regular",
            [
                "regular fit",
                "form thường",
                "form thuong"
            ]
        ]
    ];

    for (const [fit, terms] of fitRules) {
        if (includesAny(text, terms)) {
            setField("fit_type", fit, 0.85);
            break;
        }
    }

    // -----------------------------------------------------
    // MATERIAL
    // Material là chuỗi đơn.
    // Chỉ nhận diện khi mô tả có đề cập rõ.
    // -----------------------------------------------------

    const materialRules = [
        ["cotton", ["100% cotton", "vải cotton", "cotton"]],
        ["polyester", ["polyester"]],
        ["linen", ["linen", "vải lanh", "vai lanh"]],
        ["denim", ["denim", "vải jean", "vai jean"]],
        ["leather", ["da thật", "leather"]],
        ["wool", ["wool", "len"]],
        ["silk", ["silk", "lụa", "lua"]]
    ];

    for (const [material, terms] of materialRules) {
        if (includesAny(text, terms)) {
            setField("material", material, 0.8);
            break;
        }
    }

    // -----------------------------------------------------
    // COLORS
    // -----------------------------------------------------

    const colorRules = [
        ["black", ["màu đen", "đen", "black"]],
        ["white", ["màu trắng", "trắng", "white"]],
        ["gray", ["màu xám", "xám", "grey", "gray"]],
        ["red", ["màu đỏ", "đỏ", "red"]],
        ["blue", ["màu xanh dương", "xanh dương", "navy", "blue"]],
        ["green", ["màu xanh lá", "xanh lá", "green"]],
        ["yellow", ["màu vàng", "vàng", "yellow"]],
        ["pink", ["màu hồng", "hồng", "pink"]],
        ["brown", ["màu nâu", "nâu", "brown"]],
        ["beige", ["beige", "màu be"]]
    ];

    const colors = [];

    for (const [color, terms] of colorRules) {
        if (includesAny(text, terms)) {
            colors.push(color);
        }
    }

    if (colors.length) {
        setField("colors", unique(colors), 0.75);
    }

    // -----------------------------------------------------
    // STYLE
    // Ưu tiên phong cách nhận diện trực tiếp từ nội dung.
    // Chỉ dùng phong cách mặc định khi không có kết quả.
    // -----------------------------------------------------

    const styleRules = [
        [
            "sporty",
            [
                "thể thao",
                "the thao",
                "sport",
                "sportswear",
                "gym",
                "yoga",
                "aerobic",
                "zumba",
                "running",
                "cycling",
                "năng động",
                "nang dong"
            ]
        ],
        [
            "casual",
            [
                "casual",
                "hằng ngày",
                "hang ngay",
                "mặc nhà",
                "mac nha",
                "đi chơi",
                "di choi",
                "thoải mái",
                "thoai mai"
            ]
        ],
        [
            "elegant",
            [
                "công sở",
                "cong so",
                "office",
                "thanh lịch",
                "thanh lich",
                "sang trọng",
                "sang trong",
                "cao cấp",
                "cao cap",
                "elegant",
                "quý phái",
                "quy phai"
            ]
        ],
        [
            "streetwear",
            [
                "streetwear",
                "đường phố",
                "duong pho",
                "hip hop",
                "bụi bặm",
                "bui bam"
            ]
        ],
        [
            "minimalist",
            [
                "minimalist",
                "tối giản",
                "toi gian",
                "đơn giản",
                "don gian"
            ]
        ],
        [
            "vintage",
            [
                "vintage",
                "retro",
                "cổ điển",
                "co dien"
            ]
        ]
    ];

    const styles = [];

    for (const [style, terms] of styleRules) {
        if (
            ALLOWED_STYLES.includes(style) &&
            includesAny(text, terms)
        ) {
            styles.push(style);
        }
    }

    if (styles.length > 0) {
        setField("styles", unique(styles), 0.8);
    } else {
        const inferredStyles =
            inferStylesFromGarmentType(
                result.garment_type
            );

        if (inferredStyles.length > 0) {
            setField("styles", inferredStyles, 0.65);
        }
    }

    // -----------------------------------------------------
    // SIZES
    // Hỗ trợ XS đến 5XL, bao gồm 2XL, 3XL, 4XL.
    // -----------------------------------------------------

    const sizeMatches = [
        ...text.matchAll(
            /(?:size\s*)?(5xl|4xl|3xl|2xl|xxxl|xxl|xxs|xs|xl|s|m|l)\b/gi
        )
    ];

    const sizeAliases = {
        XXL: "2XL",
        XXXL: "3XL"
    };

    const sizes = unique(
        sizeMatches.map(match => {
            const value = match[1].toUpperCase();
            return sizeAliases[value] || value;
        })
    );

    if (sizes.length) {
        setField("sizes", sizes, 0.8);
    }

    // Không tự suy ra body_shapes, skin_tones, chiều cao
    // hoặc cân nặng khi dữ liệu nguồn không có thông tin.

    // -----------------------------------------------------
    // CONFIDENCE
    // -----------------------------------------------------

    const knownFields = FIELD_NAMES.filter(field => {
        const value = result[field];

        return value !== null &&
            value !== undefined &&
            value !== "" &&
            (!Array.isArray(value) || value.length > 0);
    });

    const scores = knownFields.map(
        field => confidence[field] || 0
    );

    const confidenceScore = scores.length
        ? Math.round(
            scores.reduce((sum, value) => sum + value, 0) /
            scores.length * 100
        )
        : 0;

    return {
        result,
        field_sources: sources,
        field_confidence: confidence,
        confidence_score: confidenceScore,
        analyzer_version: ANALYZER_VERSION,
        analysis_status: knownFields.length
            ? "partial"
            : "completed",
        review_status: knownFields.length
            ? "needs_review"
            : "not_reviewed"
    };
}

module.exports = {
    ANALYZER_VERSION,
    FIELD_NAMES,
    analyzeProduct,
    inferStylesFromGarmentType
};
