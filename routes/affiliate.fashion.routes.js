"use strict";

const express = require("express");
const router = express.Router();

const recommendationService = require(
    "../services/affiliate.fashion.recommendation.service"
);

router.get("/options", (req, res) => {
    return res.json({
        success: true,
        options: {
            genders: [
                { value: "male", label: "Nam" },
                { value: "female", label: "Nữ" }
            ],

            bodyShapes: [
                { value: "thin", label: "Gầy" },
                { value: "normal", label: "Cân đối" },
                { value: "heavy", label: "Đầy đặn" }
            ],

            skinTones: [
                { value: "fair", label: "Da sáng" },
                { value: "light_medium", label: "Da sáng trung bình" },
                { value: "medium", label: "Da trung bình" },
                { value: "tan", label: "Da ngăm" },
                { value: "dark", label: "Da tối" }
            ],

            styles: [
                { value: "casual", label: "Casual" },
                { value: "sport", label: "Thể thao" },
                { value: "office", label: "Công sở" },
                { value: "streetwear", label: "Streetwear" },
                { value: "minimalist", label: "Tối giản" },
                { value: "elegant", label: "Thanh lịch" },
                { value: "vintage", label: "Vintage" }
            ]
        }
    });
});

router.post("/recommendations", async (req, res) => {
    try {
        const result =
            await recommendationService.getRecommendations(
                req.body || {},
                {
                    limit: req.body?.limit
                }
            );

        return res.json({
            success: true,
            ...result
        });

    } catch (error) {
        console.error(
            "[AFFILIATE FASHION RECOMMENDATIONS]",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Không thể tạo gợi ý trang phục.",
            code: "FASHION_RECOMMENDATION_FAILED"
        });
    }
});

module.exports = router;