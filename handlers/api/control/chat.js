import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../../src/control-auth.js";
import { verifyStoredControlSession } from "../../../src/control-session-store.js";
import { getDatabase } from "../../../src/vercel-runtime.js";
import { normalizeStoredMediaMetadata } from "../../../src/message-media.js";

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function setSecurityHeaders(res) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Vary", "Cookie, Origin");
}

function getCookie(req, name) {
  for (const part of String(req.headers?.cookie || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function normalizeChatId(value) {
  const text = String(value ?? "").trim();
  return /^-\d{1,19}$/.test(text) ? text : null;
}

function normalizeMessageId(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,20}$/.test(text)) return null;
  try { return BigInt(text) > 0n ? text : null; } catch { return null; }
}

function normalizeLimit(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) ? Math.min(100, Math.max(1, number)) : 50;
}

function normalizeTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function serializeMessage(row, chatId) {
  const media = normalizeStoredMediaMetadata(row.media_metadata);
  return {
    messageId: String(row.message_id),
    userId: row.user_id == null ? null : String(row.user_id),
    senderType: row.sender_type === "bot" ? "bot" : "user",
    author: row.sender_type === "bot"
      ? "MIB"
      : row.username
        ? "@" + row.username
        : String([row.first_name, row.last_name].filter(Boolean).join(" ").trim() || "Участник"),
    text: String(row.text || ""),
    contentKind: row.content_kind,
    date: normalizeTimestamp(row.message_date),
    edited: row.is_edited === true,
    editedAt: normalizeTimestamp(row.edited_at),
    botReaction: typeof row.bot_reaction_emoji === "string" ? row.bot_reaction_emoji : null,
    replyToMessageId: row.reply_to_message_id == null ? null : String(row.reply_to_message_id),
    reply: row.reply_text == null ? null : {
      messageId: String(row.reply_to_message_id),
      author: row.reply_sender_type === "bot"
        ? "MIB"
        : row.reply_username
          ? "@" + row.reply_username
          : String([row.reply_first_name, row.reply_last_name].filter(Boolean).join(" ").trim() || "Участник"),
      text: String(row.reply_text),
    },
    media: media ? {
      type: media.type,
      label: media.label,
      fileName: media.fileName,
      mimeType: media.mimeType,
      fileSize: media.fileSize,
      width: media.width,
      height: media.height,
      duration: media.duration,
      mediaGroupId: media.mediaGroupId,
      url: "/api/control/chat-media-file?chatId=" + encodeURIComponent(chatId) +
        "&messageId=" + encodeURIComponent(String(row.message_id)),
    } : null,
  };
}

export default async function handler(req, res) {
  setSecurityHeaders(res);
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  const env = process.env;
  if (!env.DATABASE_URL || !env.TELEGRAM_BOT_TOKEN ||
      !/^\d+$/.test(String(env.CREATOR_TELEGRAM_ID || "").trim())) {
    sendJson(res, 503, { ok: false, error: "control_unavailable" });
    return;
  }

  const token = getCookie(req, CONTROL_SESSION_COOKIE);
  const sessionOptions = { botToken: env.TELEGRAM_BOT_TOKEN, creatorId: env.CREATOR_TELEGRAM_ID };
  if (!verifyControlSession(token, sessionOptions)) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  let db;
  let session;
  try {
    db = await getDatabase(env);
    session = await verifyStoredControlSession(db, token, sessionOptions);
  } catch {
    sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
    return;
  }
  if (!session) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  const url = new URL(req.url || "/", "https://control.invalid");
  const chatId = normalizeChatId(url.searchParams.get("chatId"));
  const after = normalizeMessageId(url.searchParams.get("after"));
  const before = normalizeMessageId(url.searchParams.get("before"));
  const limit = normalizeLimit(url.searchParams.get("limit"));
  if (!chatId || (after && before)) {
    sendJson(res, 400, { ok: false, error: "invalid_chat_query" });
    return;
  }

  try {
    const authorized = await db.prepare(
      "SELECT chat_id FROM authorized_chats WHERE chat_id = ?"
    ).bind(chatId).first();
    if (!authorized) {
      sendJson(res, 404, { ok: false, error: "community_not_found" });
      return;
    }

    const direction = after ? "ASC" : "DESC";
    const cursorClause = after
      ? "AND message.message_id > ?::bigint "
      : before ? "AND message.message_id < ?::bigint " : "";
    const parameters = after ? [chatId, after, limit] : before ? [chatId, before, limit] : [chatId, limit];
    const result = await db.prepare(
      "SELECT message.message_id::text AS message_id, message.user_id::text AS user_id, " +
      "message.sender_type, message.message_date, message.edited_at, message.text, " +
      "message.content_kind, message.media_metadata, message.bot_reaction_emoji, " +
      "message.reply_to_message_id::text AS reply_to_message_id, " +
      "message.is_edited, sender.username, sender.first_name, sender.last_name, " +
      "reply.text AS reply_text, reply.sender_type AS reply_sender_type, " +
      "reply_sender.username AS reply_username, reply_sender.first_name AS reply_first_name, " +
      "reply_sender.last_name AS reply_last_name " +
      "FROM messages AS message " +
      "LEFT JOIN users AS sender ON sender.user_id = message.user_id " +
      "LEFT JOIN messages AS reply ON reply.chat_id = message.chat_id " +
      "AND reply.message_id = message.reply_to_message_id " +
      "LEFT JOIN users AS reply_sender ON reply_sender.user_id = reply.user_id " +
      "WHERE message.chat_id = ? " + cursorClause +
      "ORDER BY message.message_id " + direction + " LIMIT ?"
    ).bind(...parameters).all();

    const rows = (result.results || []);
    if (!after) rows.reverse();
    sendJson(res, 200, {
      ok: true,
      chatId,
      messages: rows.map(row => serializeMessage(row, chatId)),
      hasMore: rows.length === limit && !after,
    });
  } catch (error) {
    console.error("[MIB] Control chat history failed:", error);
    sendJson(res, 503, { ok: false, error: "chat_history_unavailable" });
  }
}
