
"use strict";

function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[char]);
}

function formatVND(value) {
    const amount = Number(value || 0);
    return Number.isFinite(amount)
        ? `${amount.toLocaleString("vi-VN")}đ`
        : String(value || "0") + " VND";
}

async function sendTelegramMessage(message) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;

    if (!token || !chatId) {
        throw new Error("TELEGRAM_CONFIG_MISSING");
    }

    const response = await fetch(
        `https://api.telegram.org/bot${token}/sendMessage`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                chat_id: chatId,
                text: message,
                parse_mode: "HTML",
                disable_web_page_preview: true
            })
        }
    );

    const result = await response.json();

    if (!response.ok || !result.ok) {
        throw new Error(
            result.description || "TELEGRAM_SEND_FAILED"
        );
    }

    return result;
}

async function notifyOrderCreated(order) {
    const items = Array.isArray(order.items) ? order.items : [];

    const itemLines = items.map((item, index) => {
        return [
            `${index + 1}. <b>${escapeHtml(item.productTitle)}</b>`,
            `   Giá: ${formatVND(item.lineTotal)}`
        ].join("\n");
    }).join("\n\n");

    const message = [
        "🔔 <b>TOOLS HUB MARKETPLACE</b>",
        "",
        "🛒 <b>CÓ ĐƠN HÀNG MỚI!</b>",
        "",
        `📦 Mã đơn: <code>${escapeHtml(order.order_code)}</code>`,
        `👤 Người mua: ${escapeHtml(order.buyer_email || order.buyer_user_id)}`,
        `🧾 Số sản phẩm: ${items.length}`,
        "",
        "<b>CHI TIẾT ĐƠN HÀNG</b>",
        itemLines || "Không có thông tin sản phẩm",
        "",
        `💰 Tổng tiền: <b>${formatVND(order.total_amount)}</b>`,
        `💳 Thanh toán: ${escapeHtml(order.payment_status)}`,
        `📌 Trạng thái: ${escapeHtml(order.order_status)}`,
        "",
        `🕒 Thời gian: ${escapeHtml(order.created_at || new Date().toISOString())}`,
        "",
        "<i>Thông báo tự động từ Tools Hub Marketplace</i>"
    ].join("\n");

    return sendTelegramMessage(message);
}

module.exports = {
    sendTelegramMessage,
    notifyOrderCreated
};
