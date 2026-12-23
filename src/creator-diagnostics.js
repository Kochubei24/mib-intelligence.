import { sendTelegramMessage } from "./telegram.js";

function safeText(value, maximum = 500) {
  return String(value ?? "")
    .replace(/Bearer\s+[^\s"'<>]+/gi, "Bearer [REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
    .replace(/gsk_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, maximum);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  })[character]);
}

export function formatCreatorDiagnostic(error, context = {}) {
  const rows = [
    "🛠️ <b>Технический отчёт MIB</b>",
    "<b>Этап:</b> " + escapeHtml(safeText(context.stage || "unknown", 100)),
    "<b>Ошибка:</b> <code>" + escapeHtml(safeText(error?.name || "Error", 100)) + "</code>",
  ];

  if (error?.provider) rows.push("<b>Провайдер:</b> " + escapeHtml(safeText(error.provider, 60)));
  if (Number.isFinite(Number(error?.status)) && Number(error.status) > 0) {
    rows.push("<b>HTTP:</b> " + Math.trunc(Number(error.status)));
  }
  if (error?.code) rows.push("<b>Код:</b> " + escapeHtml(safeText(error.code, 100)));
  if (error?.providerCode) rows.push("<b>Код провайдера:</b> " + escapeHtml(safeText(error.providerCode, 120)));
  if (error?.errorType) rows.push("<b>Тип:</b> " + escapeHtml(safeText(error.errorType, 120)));
  if (error?.networkDetails?.causeName) {
    rows.push("<b>Сеть:</b> " + escapeHtml(safeText(error.networkDetails.causeName, 100)));
  }
  const message = safeText(error?.message || error, 700);
  if (message) rows.push("<b>Сообщение:</b> " + escapeHtml(message));

  const metadata = [];
  if (context.chatId != null) metadata.push("чат <code>" + escapeHtml(safeText(context.chatId, 40)) + "</code>");
  if (context.requesterUserId != null) metadata.push("пользователь <code>" + escapeHtml(safeText(context.requesterUserId, 40)) + "</code>");
  if (context.messageId != null) metadata.push("сообщение <code>" + escapeHtml(safeText(context.messageId, 40)) + "</code>");
  if (context.updateId != null) metadata.push("update <code>" + escapeHtml(safeText(context.updateId, 40)) + "</code>");
  if (metadata.length) rows.push("<b>Контекст:</b> " + metadata.join(" · "));

  return rows.join("\n");
}

/**
 * Send technical details only to the configured Creator's private Telegram chat.
 * When the failing request already came from the Creator's private chat, return
 * the report for the normal reply path instead of sending a duplicate message.
 */
export async function reportCreatorDiagnostic(env, error, context = {}) {
  const creatorId = String(env?.CREATOR_TELEGRAM_ID ?? "").trim();
  const text = formatCreatorDiagnostic(error, context);
  if (!creatorId || !env?.TELEGRAM_BOT_TOKEN) {
    console.error("[MIB] Creator diagnostic could not be delivered: Creator Telegram ID or bot token is missing", {
      stage: safeText(context.stage, 100),
      message: safeText(error?.message || error, 240),
    });
    return { delivered: false, sentToCurrentChat: false, text };
  }

  if (context.inlineResponse === true && context.chatType === "private" && String(context.chatId ?? "") === creatorId) {
    return { delivered: true, sentToCurrentChat: true, text };
  }

  try {
    await sendTelegramMessage(
      { ...env, DB: env.DB },
      creatorId,
      text,
      null,
      context.historyFailureNotificationDelivery
        ? { historyFailureNotificationDelivery: context.historyFailureNotificationDelivery }
        : { persistHistory: false },
    );
    return { delivered: true, sentToCurrentChat: false, text };
  } catch (deliveryError) {
    console.error("[MIB] Creator-only diagnostic delivery failed:", {
      stage: safeText(context.stage, 100),
      error: safeText(deliveryError?.message || deliveryError, 300),
    });
    // A durable history notification owns its retry schedule. Propagate the
    // original Telegram error so retry_after and transport metadata are kept.
    if (context.historyFailureNotificationDelivery) throw deliveryError;
    return { delivered: false, sentToCurrentChat: false, text };
  }
}
