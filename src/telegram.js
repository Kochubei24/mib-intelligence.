import { storeBotMessage } from "./message-memory.js";
import { markTelegramUpdateResponseDelivered } from "./telegram-update-receipts.js";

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


function tagName(tag) {
  return tag.match(/^<\/?([a-zA-Z0-9-]+)/)?.[1]?.toLowerCase() || null;
}

function isClosingTag(tag) {
  return /^<\//.test(tag);
}

function isVoidTag(tag) {
  return /\/>$/.test(tag);
}

function visibleTokenLength(token) {
  if (token.startsWith("<")) return 0;
  if (/^&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]+);$/i.test(token)) return 1;
  return characterLength(token);
}

export function splitTelegramHtmlMessage(value, limit = TELEGRAM_TEXT_LIMIT) {
  const source = String(value ?? "");
  const tokens = source.match(/<[^>]*>|&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]+);|[^<&]+|[<&]/gi) || [];
  const parts = [];
  let current = "";
  let visibleLength = 0;
  const stack = [];
  const append = token => { current += token; };

  const closeChunk = () => {
    if (!current) return;
    for (let i = stack.length - 1; i >= 0; i--) current += `</${stack[i].name}>`;
    parts.push(current);
    current = stack.map(item => item.raw).join("");
    visibleLength = 0;
  };

  for (const token of tokens) {
    if (token.startsWith("<")) {
      const name = tagName(token);
      if (isClosingTag(token)) {
        const index = stack.map(item => item.name).lastIndexOf(name);
        if (index >= 0) stack.splice(index, 1);
      } else if (name && !isVoidTag(token)) {
        stack.push({ name, raw: token });
      }
      append(token);
      continue;
    }

    const length = visibleTokenLength(token);
    if (visibleLength + length > limit && visibleLength > 0) closeChunk();

    if (length > limit) {
      const chars = Array.from(token);
      let segment = "";
      for (const char of chars) {
        if (visibleLength >= limit) {
          append(segment);
          closeChunk();
          segment = "";
        }
        segment += char;
        visibleLength++;
      }
      append(segment);
      continue;
    }

    append(token);
    visibleLength += length;
  }

  if (current) {
    for (let i = stack.length - 1; i >= 0; i--) current += `</${stack[i].name}>`;
    parts.push(current);
  }
  return parts.length ? parts : [""];
}
async function sendTelegramPart(env, chatId, text, replyToMessageId) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (replyToMessageId) {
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
  return sent;
}

async function persistTelegramMessage(env, chatId, sent, replyToMessageId, options) {
  if (options.persistHistory !== false) {
    await storeBotMessage(env.DB, {
      ...sent,
      chat: sent.chat || { id: chatId, type: "private" },
      reply_to_message: sent.reply_to_message || (replyToMessageId
        ? { message_id: replyToMessageId }
        : null),
    }, options);
  }
  if (options.updateId != null) {
    await markTelegramUpdateResponseDelivered(env.DB, options.updateId);
  }
}

export async function sendTelegramMessagePart(env, chatId, text, replyToMessageId, options = {}) {
  const sent = await sendTelegramPart(env, chatId, text, replyToMessageId);
  await persistTelegramMessage(env, chatId, sent, replyToMessageId, options);
  return sent;
}

export async function sendTelegramMessage(env, chatId, text, replyToMessageId, options = {}) {
  const parts = splitTelegramHtmlMessage(text);
  const sentMessages = [];

  for (let index = 0; index < parts.length; index++) {
    const replyId = index === 0 ? replyToMessageId : null;
    const sent = await sendTelegramMessagePart(env, chatId, parts[index], replyId, options);
    sentMessages.push(sent);
  }

  return sentMessages[0] || null;
}
