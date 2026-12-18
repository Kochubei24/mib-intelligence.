import { storeBotMessage } from "./message-memory.js";

const TELEGRAM_API = "https://api.telegram.org";

export async function sendTelegramMessage(env, chatId, text, replyToMessageId) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (replyToMessageId) {
    payload.reply_parameters = { message_id: replyToMessageId, allow_sending_without_reply: true };
  }

  const response = await fetch(`${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Telegram sendMessage failed: ${response.status} ${body}`);
  }
  const result = await response.json();
  const sent = result?.result;
  if (result?.ok && sent?.message_id != null && sent?.text) {
    await storeBotMessage(env.DB, {
      ...sent,
      chat: sent.chat || { id: chatId, type: "private" },
      reply_to_message: sent.reply_to_message || (replyToMessageId
        ? { message_id: replyToMessageId }
        : null),
    });
  }
  return sent || null;
}
