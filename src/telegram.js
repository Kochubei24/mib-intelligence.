import { storeBotMessage } from "./message-memory.js";

const TELEGRAM_API = "https://api.telegram.org";
const TELEGRAM_TEXT_LIMIT = 3800;

function characterLength(value) {
  return Array.from(String(value)).length;
}

function splitLongLine(line, limit) {
  if (characterLength(line) <= limit) return [line];
  const words = line.match(/\S+\s*|\s+/gu) || [line];
  const parts = [];
  let current = "";

  for (const word of words) {
    if (characterLength(word) > limit) {
      if (current) parts.push(current);
      current = "";
      const characters = Array.from(word);
      while (characters.length > limit) {
        parts.push(characters.splice(0, limit).join(""));
      }
      current = characters.join("");
      continue;
    }
    if (characterLength(current + word) > limit && current) {
      parts.push(current);
      current = word;
    } else {
      current += word;
    }
  }
  if (current) parts.push(current);
  return parts;
}

export function splitTelegramMessage(value, limit = TELEGRAM_TEXT_LIMIT) {
  const parts = [];
  let current = "";

  for (const line of String(value ?? "").split("\n")) {
    const segments = splitLongLine(line, Math.max(1, limit - 1));
    for (let index = 0; index < segments.length; index++) {
      const separator = index === 0 && current ? "\n" : "";
      const candidate = current + separator + segments[index];
      if (characterLength(candidate) > limit && current) {
        parts.push(current);
        current = separator + segments[index];
      } else {
        current = candidate;
      }
    }
  }

  if (current || !parts.length) parts.push(current);
  return parts;
}

export async function sendTelegramMessage(env, chatId, text, replyToMessageId, options = {}) {
  const parts = splitTelegramMessage(text);
  const sentMessages = [];

  for (let index = 0; index < parts.length; index++) {
    const payload = {
      chat_id: chatId,
      text: parts[index],
      parse_mode: "HTML",
      disable_web_page_preview: true,
    };
    if (index === 0 && replyToMessageId) {
      payload.reply_parameters = { message_id: replyToMessageId, allow_sending_without_reply: true };
    }

    const response = await fetch(
      TELEGRAM_API + "/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
    if (!response.ok) {
      const body = await response.text();
      throw new Error("Telegram sendMessage failed: " + response.status + " " + body);
    }
    const result = await response.json();
    if (!result?.ok) {
      throw new Error("Telegram sendMessage was not accepted: " + (result?.description || "unknown Telegram API error"));
    }
    const sent = result?.result;
    if (sent?.message_id == null || typeof sent.text !== "string") {
      throw new Error("Telegram sendMessage returned an incomplete success response");
    }
    await storeBotMessage(env.DB, {
      ...sent,
      chat: sent.chat || { id: chatId, type: "private" },
      reply_to_message: sent.reply_to_message || (index === 0 && replyToMessageId
        ? { message_id: replyToMessageId }
        : null),
    }, options);
    sentMessages.push(sent);
  }

  return sentMessages[0] || null;
}
