
"use strict";

/*
 * TOOLS HUB — PAYMENT EXCHANGE RATE SERVICE
 *
 * Chức năng:
 * - Lấy tỷ giá tham chiếu VND/USD từ Frankfurter API.
 * - Cache tỷ giá trong 30 phút để hạn chế request.
 * - Quy đổi VND sang USD và làm tròn đến 2 chữ số.
 * - Trả về tỷ giá và ngày tỷ giá để lưu cùng payment.
 *
 * Quan hệ:
 * - Được sử dụng bởi routes/paypal.js.
 * - Không truy cập Database.
 * - Không tự tạo hoặc xác nhận giao dịch thanh toán.
 *
 * Cách sử dụng:
 * - getVndUsdRate()
 * - convertVndToUsd(amountVnd)
 */

const API_BASE_URL = "https://api.frankfurter.dev/v2";

const CACHE_TTL_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10000;

let rateCache = null;
let rateCacheExpiresAt = 0;
let pendingRateRequest = null;

/* Kiểm tra ngày theo định dạng YYYY-MM-DD. */
function isValidDate(value) {
  if (typeof value !== "string") {
    return false;
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const date = new Date(`${value}T00:00:00.000Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

/* Lấy và kiểm tra tỷ giá VND/USD. */
async function fetchVndUsdRate() {
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(
      `${API_BASE_URL}/rate/VND/USD`,
      {
        method: "GET",
        headers: {
          Accept: "application/json"
        },
        signal: controller.signal
      }
    );

    if (!response.ok) {
      throw new Error("EXCHANGE_RATE_PROVIDER_ERROR");
    }

    const data = await response.json();

    const rate = Number(data?.rate);

    if (
      data?.base !== "VND" ||
      data?.quote !== "USD" ||
      !Number.isFinite(rate) ||
      rate <= 0 ||
      !isValidDate(data?.date)
    ) {
      throw new Error("INVALID_EXCHANGE_RATE_RESPONSE");
    }

    return {
      base: "VND",
      quote: "USD",
      rate,
      date: data.date,
      source: "frankfurter"
    };

  } catch (err) {
    if (
      err.name === "AbortError" ||
      err.name === "TimeoutError"
    ) {
      throw new Error("EXCHANGE_RATE_TIMEOUT");
    }

    if (
      [
        "EXCHANGE_RATE_PROVIDER_ERROR",
        "INVALID_EXCHANGE_RATE_RESPONSE"
      ].includes(err.message)
    ) {
      throw err;
    }

    throw new Error("EXCHANGE_RATE_UNAVAILABLE");

  } finally {
    clearTimeout(timeout);
  }
}

/* Lấy tỷ giá từ cache hoặc gọi API. */
async function getVndUsdRate() {
  const now = Date.now();

  if (
    rateCache &&
    now < rateCacheExpiresAt
  ) {
    return {
      ...rateCache
    };
  }

  if (pendingRateRequest) {
    const result = await pendingRateRequest;

    return {
      ...result
    };
  }

  pendingRateRequest = fetchVndUsdRate();

  try {
    const result = await pendingRateRequest;

    rateCache = result;
    rateCacheExpiresAt = Date.now() + CACHE_TTL_MS;

    return {
      ...result
    };

  } finally {
    pendingRateRequest = null;
  }
}

/* Quy đổi số tiền VND sang USD. */
async function convertVndToUsd(amountVnd) {
  const amount = Number(amountVnd);

  if (
    !Number.isSafeInteger(amount) ||
    amount <= 0
  ) {
    throw new Error("INVALID_VND_AMOUNT");
  }

  const exchange = await getVndUsdRate();

  const rawUsd = amount * exchange.rate;

  if (
    !Number.isFinite(rawUsd) ||
    rawUsd <= 0
  ) {
    throw new Error("INVALID_USD_AMOUNT");
  }

  const amountUsdCents = Math.round(
    rawUsd * 100
  );

  if (
    !Number.isSafeInteger(amountUsdCents) ||
    amountUsdCents <= 0
  ) {
    throw new Error("INVALID_USD_AMOUNT");
  }

  return {
    amountVnd: amount,
    amountUsd: (amountUsdCents / 100).toFixed(2),
    exchangeRate: exchange.rate.toFixed(10),
    exchangeRateDate: exchange.date,
    currency: "USD",
    source: exchange.source
  };
}

module.exports = {
  getVndUsdRate,
  convertVndToUsd
};
