import { storeBotMessage } from "./message-memory.js";
import { markTelegramUpdateResponseDelivered } from "./telegram-update-receipts.js";
import {
  getTelegramUpdateTask, prepareTelegramUpdateResponse, prepareTelegramUpdateDeadlineFailureResponse, claimTelegramUpdateTaskDelivery,
  advanceTelegramUpdateDelivery, completeTelegramUpdateTask,
  hasActiveTelegramUpdateTaskLease,
} from "./telegram-update-tasks.js";

const TELEGRAM_API = "https://api.telegram.org";
const TELEGRAM_TEXT_LIMIT = 3800;
const TELEGRAM_REQUEST_TIMEOUT_MS = 30_000;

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
export class TelegramApiError extends Error {
  constructor({ httpStatus = null, errorCode = null, description, parameters = null } = {}) {
    super("Telegram sendMessage was not accepted: " + (description || "unknown Telegram API error"));
    this.name = "TelegramApiError";
    this.httpStatus = Number.isInteger(httpStatus) ? httpStatus : null;
    this.errorCode = Number.isInteger(errorCode) ? errorCode : null;
    this.parameters = parameters && typeof parameters === "object" ? parameters : null;
    const retryAfter = Number(this.parameters?.retry_after);
    this.retryAfterSeconds = Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : null;
    const migratedChatId = Number(this.parameters?.migrate_to_chat_id);
    this.migrateToChatId = Number.isSafeInteger(migratedChatId) ? migratedChatId : null;
  }
}

async function sendTelegramPart(env, chatId, text, replyToMessageId, timeoutMs = TELEGRAM_REQUEST_TIMEOUT_MS) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (replyToMessageId) {
    payload.reply_parameters = { message_id: replyToMessageId, allow_sending_without_reply: true };
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("Telegram API request timed out")),
    Math.max(1, Math.min(TELEGRAM_REQUEST_TIMEOUT_MS, Number(timeoutMs) || TELEGRAM_REQUEST_TIMEOUT_MS)),
  );
  try {
    const response = await fetch(
      TELEGRAM_API + "/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      },
    );
    const body = typeof response.text === "function"
      ? await response.text()
      : JSON.stringify(await response.json());
    let result = null;
    try {
      result = body ? JSON.parse(body) : null;
    } catch {
      // Keep a readable transport error even if Telegram or an intermediary
      // returns a non-JSON body.
    }
    if (!response.ok || !result?.ok) {
      throw new TelegramApiError({
        httpStatus: response.status,
        errorCode: result?.error_code,
        description: result?.description || body || "unknown Telegram API error",
        parameters: result?.parameters,
      });
    }
    const sent = result?.result;
    if (sent?.message_id == null || typeof sent.text !== "string") {
      throw new Error("Telegram sendMessage returned an incomplete success response");
    }
    return sent;
  } finally {
    clearTimeout(timeout);
  }
}

async function persistTelegramMessage(env, chatId, sent, replyToMessageId, options) {
  await storeBotMessage(env.DB, {
    ...sent,
    chat: sent.chat || { id: chatId, type: "private" },
    reply_to_message: sent.reply_to_message || (replyToMessageId
      ? { message_id: replyToMessageId }
      : null),
  }, options);
  if (options.updateId != null) {
    await markTelegramUpdateResponseDelivered(env.DB, options.updateId);
  }
}

export async function sendTelegramMessagePart(env, chatId, text, replyToMessageId, options = {}) {
  const sent = await sendTelegramPart(env, chatId, text, replyToMessageId, options.timeoutMs);
  await persistTelegramMessage(env, chatId, sent, replyToMessageId, options);
  return sent;
}

async function sendDurableTelegramMessage(env, chatId, text, replyToMessageId, options) {
  const updateId = options.updateId;
  const token = options.taskToken;
  if (updateId == null || !token) throw new Error("Durable Telegram delivery requires update ID and task token");

  let task = await getTelegramUpdateTask(env.DB, updateId);
  if (!task) throw new Error("Durable Telegram update task was not found");
  if (task.status === "completed") return null;
  if (task.status === "processing") {
    const parts = splitTelegramHtmlMessage(text);
    let prepared = await prepareTelegramUpdateResponse(env.DB, updateId, token, parts);
    if (!prepared) {
      // If generation crossed its absolute deadline, replace the late answer
      // with a bounded timeout response and start a fresh 30-second delivery stage.
      prepared = await prepareTelegramUpdateDeadlineFailureResponse(env.DB, updateId, token);
    }
    if (!prepared) throw new Error("Could not persist Telegram response before delivery");
    task = await getTelegramUpdateTask(env.DB, updateId);
  }
  if (task?.status === "prepared") {
    task = await claimTelegramUpdateTaskDelivery(env.DB, updateId, token);
  }
  if (!task || task.status !== "delivering" || task.lease_token !== token) {
    throw new Error("Telegram response delivery is not owned by this task lease");
  }

  const parts = Array.isArray(task.response_parts)
    ? task.response_parts
    : JSON.parse(String(task.response_parts || "[]"));
  let firstSent = null;
  for (let index = Number(task.next_part_index || 0); index < parts.length; index++) {
    if (!await hasActiveTelegramUpdateTaskLease(env.DB, updateId, token)) {
      throw new Error("Telegram response sender no longer owns the update task lease");
    }
    const remainingDeliveryMs = new Date(task.delivery_deadline_at).getTime() - Date.now();
    if (!Number.isFinite(remainingDeliveryMs) || remainingDeliveryMs <= 0) {
      throw new Error("Telegram response delivery deadline expired");
    }
    const replyId = index === 0 ? task.reply_to_message_id ?? replyToMessageId : null;
    const sent = await sendTelegramMessagePart(env, chatId, parts[index], replyId, {
      persistHistory: Boolean(task.persist_history),
      updateId,
      timeoutMs: remainingDeliveryMs,
    });
    if (index === 0) firstSent = sent;
    const advanced = await advanceTelegramUpdateDelivery(
      env.DB, updateId, token, index, sent.message_id,
    );
    if (!advanced) {
      throw new Error("Telegram accepted a response part but its durable checkpoint was not saved");
    }
  }

  const completed = await completeTelegramUpdateTask(env.DB, updateId, token);
  if (!completed) throw new Error("Could not complete durable Telegram response delivery");
  return firstSent;
}

export async function sendTelegramMessage(env, chatId, text, replyToMessageId, options = {}) {
  if (options.taskToken) {
    return sendDurableTelegramMessage(env, chatId, text, replyToMessageId, options);
  }
  const parts = splitTelegramHtmlMessage(text);
  const sentMessages = [];

  for (let index = 0; index < parts.length; index++) {
    const replyId = index === 0 ? replyToMessageId : null;
    const sent = await sendTelegramMessagePart(env, chatId, parts[index], replyId, options);
    sentMessages.push(sent);
  }

  return sentMessages[0] || null;
}
