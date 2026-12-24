
"use strict";

/*
 * TOOLS HUB — PAYPAL SERVICE
 *
 * Chức năng:
 * - Lấy OAuth 2.0 access token từ PayPal.
 * - Tạo PayPal Order với intent CAPTURE.
 * - Cấu hình URL quay về và URL hủy thanh toán.
 * - Capture Order sau khi người mua chấp thuận.
 * - Đọc thông tin Order trực tiếp từ PayPal.
 * - Xác minh trạng thái, số tiền, tiền tệ và tài khoản nhận tiền.
 *
 * Quan hệ:
 * - Được sử dụng bởi routes/paypal.js.
 * - Không trực tiếp cập nhật Database hoặc kích hoạt gói.
 *
 * Cách sử dụng:
 * - createOrder()
 * - captureOrder()
 * - getOrderDetails()
 * - verifyCompletedCapture()
 *
 * Lỗi thường gặp:
 * - PAYPAL_CONFIG_MISSING
 * - PAYPAL_AUTH_FAILED
 * - PAYPAL_API_ERROR
 * - PAYPAL_ORDER_NOT_FOUND
 * - PAYPAL_CAPTURE_NOT_COMPLETED
 * - PAYPAL_AMOUNT_MISMATCH
 * - PAYPAL_CURRENCY_MISMATCH
 * - PAYPAL_MERCHANT_MISMATCH
 */

const crypto = require("crypto");

const REQUEST_TIMEOUT_MS = 20000;
const TOKEN_CACHE_MARGIN_MS = 60000;

let cachedToken = null;

/* Lấy cấu hình môi trường PayPal. */
function getConfig() {
    const environment = String(
        process.env.PAYPAL_ENV || "sandbox"
    ).trim().toLowerCase();

    const clientId = String(
        process.env.PAYPAL_CLIENT_ID || ""
    ).trim();

    const clientSecret = String(
        process.env.PAYPAL_CLIENT_SECRET || ""
    ).trim();

    const merchantId = String(
        process.env.PAYPAL_MERCHANT_ID || ""
    ).trim();

    if (
        !["sandbox", "live"].includes(environment) ||
        !clientId ||
        !clientSecret
    ) {
        throw new Error("PAYPAL_CONFIG_MISSING");
    }

    return {
        environment,
        clientId,
        clientSecret,
        merchantId,
        baseUrl: environment === "live"
            ? "https://api-m.paypal.com"
            : "https://api-m.sandbox.paypal.com"
    };
}

/* Kiểm tra và chuẩn hóa callback URL. */
function validateCallbackUrl(value, errorCode) {
    const urlValue = String(value || "").trim();

    if (!urlValue) {
        throw new Error(errorCode);
    }

    let parsed;

    try {
        parsed = new URL(urlValue);
    } catch {
        throw new Error(errorCode);
    }

    if (
        parsed.protocol !== "https:" ||
        parsed.username ||
        parsed.password
    ) {
        throw new Error(errorCode);
    }

    return parsed.toString();
}

/* Gọi PayPal API và xử lý lỗi HTTP. */
async function paypalRequest(url, options = {}) {
    let response;

    try {
        response = await fetch(url, {
            ...options,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
    } catch {
        throw new Error("PAYPAL_API_UNAVAILABLE");
    }

    let data = {};

    try {
        data = await response.json();
    } catch {
        data = {};
    }

    if (!response.ok) {
        const error = new Error("PAYPAL_API_ERROR");

        error.status = response.status;
        error.paypalError = String(
            data.name || data.error || ""
        ).slice(0, 100);

        error.paypalMessage = String(
            data.message || ""
        ).slice(0, 500);

        error.paypalDetails = Array.isArray(data.details)
            ? data.details.map(item => ({
                issue: item.issue,
                description: item.description
            }))
            : [];

        console.error("PAYPAL HTTP API ERROR:", {
            status: error.status,
            name: error.paypalError,
            message: error.paypalMessage,
            details: error.paypalDetails
        });

        throw error;
    }

    return data;
}

/* Lấy OAuth access token và cache theo thời hạn PayPal cấp. */
async function getAccessToken() {
    const config = getConfig();
    const now = Date.now();

    if (
        cachedToken &&
        cachedToken.environment === config.environment &&
        cachedToken.clientId === config.clientId &&
        now < cachedToken.expiresAt - TOKEN_CACHE_MARGIN_MS
    ) {
        return cachedToken.value;
    }

    const credentials = Buffer.from(
        `${config.clientId}:${config.clientSecret}`
    ).toString("base64");

    let response;

    try {
        response = await fetch(
            `${config.baseUrl}/v1/oauth2/token`,
            {
                method: "POST",
                headers: {
                    Authorization: `Basic ${credentials}`,
                    "Content-Type": "application/x-www-form-urlencoded"
                },
                body: "grant_type=client_credentials",
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            }
        );
    } catch {
        throw new Error("PAYPAL_AUTH_FAILED");
    }

    let data = {};

    try {
        data = await response.json();
    } catch {
        data = {};
    }

    if (
        !response.ok ||
        !data.access_token ||
        !Number.isFinite(Number(data.expires_in))
    ) {
        cachedToken = null;
        throw new Error("PAYPAL_AUTH_FAILED");
    }

    cachedToken = {
        value: data.access_token,
        environment: config.environment,
        clientId: config.clientId,
        expiresAt: now + Number(data.expires_in) * 1000
    };

    return cachedToken.value;
}

/* Chuẩn hóa và kiểm tra PayPal Request ID. */
function normalizeRequestId(value) {
    const requestId = String(
        value || crypto.randomUUID()
    ).trim();

    if (
        !requestId ||
        requestId.length > 108 ||
        !/^[a-zA-Z0-9._:-]+$/.test(requestId)
    ) {
        throw new Error("INVALID_PAYPAL_REQUEST_ID");
    }

    return requestId;
}

/* Kiểm tra Order ID. */
function validateOrderId(orderId) {
    const value = String(orderId || "").trim();

    if (
        !value ||
        value.length > 36 ||
        !/^[A-Z0-9]+$/.test(value)
    ) {
        throw new Error("INVALID_PAYPAL_ORDER_ID");
    }

    return value;
}

/* Kiểm tra số tiền USD theo định dạng hai chữ số thập phân. */
function validateUsdAmount(value) {
    const amount = String(value ?? "").trim();

    if (
        !/^\d{1,10}\.\d{2}$/.test(amount) ||
        Number(amount) <= 0 ||
        !Number.isFinite(Number(amount))
    ) {
        throw new Error("INVALID_PAYPAL_AMOUNT");
    }

    return amount;
}

/* Tạo PayPal Order từ backend và cấu hình callback. */
async function createOrder({
    paymentId,
    amountUsd,
    description,
    returnUrl,
    cancelUrl
}) {
    const config = getConfig();

    const id = Number(paymentId);
    const amount = validateUsdAmount(amountUsd);

    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error("INVALID_PAYMENT_ID");
    }

    const validatedReturnUrl = validateCallbackUrl(
        returnUrl,
        "PAYPAL_RETURN_URL_INVALID"
    );

    const validatedCancelUrl = validateCallbackUrl(
        cancelUrl,
        "PAYPAL_CANCEL_URL_INVALID"
    );

    const token = await getAccessToken();

    const requestId = normalizeRequestId(
        `create-payment-${id}`
    );

    const data = await paypalRequest(
        `${config.baseUrl}/v2/checkout/orders`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
                "PayPal-Request-Id": requestId,
                Prefer: "return=representation"
            },
            body: JSON.stringify({
                intent: "CAPTURE",

                purchase_units: [
                    {
                        reference_id: `payment-${id}`,
                        custom_id: String(id),

                        description: String(
                            description || `Tools Hub payment ${id}`
                        ).slice(0, 127),

                        amount: {
                            currency_code: "USD",
                            value: amount
                        }
                    }
                ],

                payment_source: {
                    paypal: {
                        experience_context: {
                            return_url: validatedReturnUrl,
                            cancel_url: validatedCancelUrl,
                            user_action: "PAY_NOW",
                            shipping_preference: "NO_SHIPPING"
                        }
                    }
                }
            })
        }
    );

    // Ghi nhận cấu trúc response cần thiết để chẩn đoán.
    console.log("PAYPAL CREATE ORDER RESPONSE:", {
        id: data.id || null,
        status: data.status || null,
        intent: data.intent || null,
        links: Array.isArray(data.links)
            ? data.links.map(item => ({
                rel: item.rel,
                method: item.method
            }))
            : [],
        hasPurchaseUnits: Array.isArray(data.purchase_units),
        error: data.name || data.error || null,
        message: data.message || null,
        details: Array.isArray(data.details)
            ? data.details.map(item => ({
                issue: item.issue,
                description: item.description
            }))
            : []
    });

        if (
            !data.id ||
            !["CREATED", "PAYER_ACTION_REQUIRED"].includes(data.status)
        ) {
            const error = new Error("PAYPAL_ORDER_CREATE_FAILED");

            error.paypalStatus = data.status || null;
            error.paypalOrderId = data.id || null;

            throw error;
        }
    return {
        orderId: validateOrderId(data.id),
        status: data.status,

        links: Array.isArray(data.links)
            ? data.links.map(item => ({
                rel: item.rel,
                href: item.href,
                method: item.method
            }))
            : []
    };
}

/* Capture PayPal Order sau khi người mua chấp thuận. */
async function captureOrder(orderId, requestId) {
    const config = getConfig();
    const id = validateOrderId(orderId);
    const token = await getAccessToken();

    const data = await paypalRequest(
        `${config.baseUrl}/v2/checkout/orders/${encodeURIComponent(id)}/capture`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
                "PayPal-Request-Id": normalizeRequestId(requestId),
                Prefer: "return=representation"
            },
            body: "{}"
        }
    );

    return data;
}

/* Đọc trạng thái Order trực tiếp từ PayPal. */
async function getOrderDetails(orderId) {
    const config = getConfig();
    const id = validateOrderId(orderId);
    const token = await getAccessToken();

    return paypalRequest(
        `${config.baseUrl}/v2/checkout/orders/${encodeURIComponent(id)}`,
        {
            method: "GET",
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: "application/json"
            }
        }
    );
}

/* Xác minh Capture đã hoàn tất và khớp giao dịch nội bộ. */
function verifyCompletedCapture(order, {
    expectedOrderId,
    expectedAmountUsd,
    expectedPaymentId
}) {
    const config = getConfig();

    if (!config.merchantId) {
        throw new Error("PAYPAL_MERCHANT_ID_MISSING");
    }

    const orderId = validateOrderId(expectedOrderId);

    const expectedAmount = validateUsdAmount(
        expectedAmountUsd
    );

    const paymentId = Number(expectedPaymentId);

    if (!Number.isSafeInteger(paymentId) || paymentId <= 0) {
        throw new Error("INVALID_PAYMENT_ID");
    }

    if (
        !order ||
        order.id !== orderId ||
        order.status !== "COMPLETED"
    ) {
        throw new Error("PAYPAL_CAPTURE_NOT_COMPLETED");
    }

    if (
        !Array.isArray(order.purchase_units) ||
        order.purchase_units.length !== 1
    ) {
        throw new Error("PAYPAL_PURCHASE_UNIT_INVALID");
    }

    const unit = order.purchase_units[0];

    if (
        String(unit.custom_id || "") !== String(paymentId)
    ) {
        throw new Error("PAYPAL_PAYMENT_REFERENCE_MISMATCH");
    }

    if (
        String(unit.amount?.currency_code || "") !== "USD"
    ) {
        throw new Error("PAYPAL_CURRENCY_MISMATCH");
    }

    if (
        String(unit.amount?.value || "") !== expectedAmount
    ) {
        throw new Error("PAYPAL_AMOUNT_MISMATCH");
    }

    if (
        String(unit.payee?.merchant_id || "") !== config.merchantId
    ) {
        throw new Error("PAYPAL_MERCHANT_MISMATCH");
    }

    const captures = unit.payments?.captures;

    if (!Array.isArray(captures) || captures.length !== 1) {
        throw new Error("PAYPAL_CAPTURE_INVALID");
    }

    const capture = captures[0];

    if (
        capture.status !== "COMPLETED" ||
        !capture.id
    ) {
        throw new Error("PAYPAL_CAPTURE_NOT_COMPLETED");
    }

    if (
        String(capture.amount?.currency_code || "") !== "USD"
    ) {
        throw new Error("PAYPAL_CURRENCY_MISMATCH");
    }

    if (
        String(capture.amount?.value || "") !== expectedAmount
    ) {
        throw new Error("PAYPAL_AMOUNT_MISMATCH");
    }

    return {
        verified: true,
        orderId,
        captureId: String(capture.id),
        status: capture.status,
        amountUsd: capture.amount.value,
        currency: capture.amount.currency_code,
        merchantId: unit.payee.merchant_id,
        payerId: order.payment_source?.paypal?.account_id || null
    };
}

module.exports = {
    getAccessToken,
    createOrder,
    captureOrder,
    getOrderDetails,
    verifyCompletedCapture
};
