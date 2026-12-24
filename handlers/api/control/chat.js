import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../../src/control-auth.js";
import { verifyStoredControlSession } from "../../../src/control-session-store.js";
import { getDatabase } from "../../../src/vercel-runtime.js";
import { storeBotMessage } from "../../../src/message-memory.js";
import { normalizeStoredMediaMetadata } from "../../../src/message-media.js";
import { normalizeCreatorReaction } from "../../../src/message-reactions.js";

export const config = { api: { bodyParser: false } };

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_CAPTION_LENGTH = 900;
const MAX_REACTION_MESSAGE_ID = 2_147_483_647;
const MIN_CHAT_ID = -(2n ** 63n);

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

function isSameOrigin(req) {
  const origin = String(req.headers?.origin || "");
  const hostHeader = req.headers?.["x-forwarded-host"] || req.headers?.host || "";
  const protocol = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const host = String(hostHeader).split(",")[0].trim().toLowerCase();
  if (!origin || !host || protocol !== "https") return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function normalizeChatId(value) {
  const text = String(value ?? "").trim();
  if (!/^-?\d{1,19}$/.test(text)) return null;
  try {
    const id = BigInt(text);
    return id < 0n && id >= MIN_CHAT_ID ? id.toString() : null;
  } catch {
    return null;
  }
}

function normalizeMessageId(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,20}$/.test(text)) return null;
  try {
    return BigInt(text) > 0n ? text : null;
  } catch {
    return null;
  }
}

function normalizeTelegramMessageId(value) {
  const text = normalizeMessageId(value);
  if (!text) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 && number <= MAX_REACTION_MESSAGE_ID
    ? { text, number }
    : null;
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
      url: "/api/control/chat?media=1&chatId=" + encodeURIComponent(chatId) +
        "&messageId=" + encodeURIComponent(String(row.message_id)),
    } : null,
  };
}

async function readRequestBuffer(req, maxBytes = MAX_REQUEST_BYTES) {
  const declaredLength = Number(req.headers?.["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    const error = new Error("request_too_large");
    error.code = "request_too_large";
    throw error;
  }
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      const error = new Error("request_too_large");
      error.code = "request_too_large";
      throw error;
    }
    return req.body;
  }
  if (typeof req.body === "string") {
    const buffer = Buffer.from(req.body, "utf8");
    if (buffer.length > maxBytes) {
      const error = new Error("request_too_large");
      error.code = "request_too_large";
      throw error;
    }
    return buffer;
  }
  if (req.body && typeof req.body === "object") {
    const buffer = Buffer.from(JSON.stringify(req.body), "utf8");
    if (buffer.length > maxBytes) {
      const error = new Error("request_too_large");
      error.code = "request_too_large";
      throw error;
    }
    return buffer;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      const error = new Error("request_too_large");
      error.code = "request_too_large";
      throw error;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

function parseJsonBody(buffer) {
  try {
    const body = JSON.parse(buffer.toString("utf8"));
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function parseMultipart(buffer, contentType) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = String(boundaryMatch?.[1] || boundaryMatch?.[2] || "").trim();
  if (!boundary || boundary.length > 200) return null;

  const delimiter = Buffer.from("--" + boundary);
  const separator = Buffer.from("\r\n--" + boundary);
  const fields = {};
  let file = null;
  let cursor = buffer.indexOf(delimiter);
  while (cursor >= 0) {
    cursor += delimiter.length;
    if (buffer.subarray(cursor, cursor + 2).toString() === "--") break;
    if (buffer.subarray(cursor, cursor + 2).toString() === "\r\n") cursor += 2;

    const headerEnd = buffer.indexOf(Buffer.from("\r\n\r\n"), cursor);
    if (headerEnd < 0) return null;
    const headers = buffer.subarray(cursor, headerEnd).toString("utf8");
    const bodyStart = headerEnd + 4;
    const next = buffer.indexOf(separator, bodyStart);
    if (next < 0) return null;

    const body = buffer.subarray(bodyStart, next);
    const name = /name="([^"]+)"/i.exec(headers)?.[1] || "";
    const filename = /filename="([^"]*)"/i.exec(headers)?.[1];
    const mimeType = /content-type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim() || "application/octet-stream";

    if (filename !== undefined) {
      if (file || name !== "file" || !filename) return null;
      file = {
        filename: filename.replace(/[\\/\r\n"]/g, "_").slice(0, 180),
        mimeType: mimeType.replace(/[\r\n]/g, "").slice(0, 127),
        buffer: body,
      };
    } else if (name) {
      fields[name] = body.toString("utf8").trim();
    }
    cursor = next + 2;
  }
  return file ? { fields, file } : null;
}

function isValidRequestId(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function chooseTelegramMethod(file) {
  const mime = String(file.mimeType || "").toLowerCase();
  const name = String(file.filename || "").toLowerCase();
  if (mime === "image/gif" || name.endsWith(".gif")) return { method: "sendAnimation", field: "animation" };
  if (mime === "image/jpeg" || mime === "image/png" || name.endsWith(".jpg") ||
      name.endsWith(".jpeg") || name.endsWith(".png")) return { method: "sendPhoto", field: "photo" };
  if (mime === "video/mp4" || name.endsWith(".mp4")) return { method: "sendVideo", field: "video" };
  if (mime === "audio/ogg" || mime === "audio/opus" || name.endsWith(".ogg") || name.endsWith(".opus")) {
    return { method: "sendVoice", field: "voice" };
  }
  if (mime === "audio/mpeg" || mime === "audio/mp4" || name.endsWith(".mp3") || name.endsWith(".m4a")) {
    return { method: "sendAudio", field: "audio" };
  }
  return { method: "sendDocument", field: "document" };
}

async function authenticateRequest(req, env) {
  if (!env.DATABASE_URL || !env.TELEGRAM_BOT_TOKEN ||
      !/^\d+$/.test(String(env.CREATOR_TELEGRAM_ID || "").trim())) {
    return { error: "control_unavailable", status: 503 };
  }
  const token = getCookie(req, CONTROL_SESSION_COOKIE);
  const sessionOptions = { botToken: env.TELEGRAM_BOT_TOKEN, creatorId: env.CREATOR_TELEGRAM_ID };
  if (!verifyControlSession(token, sessionOptions)) return { error: "unauthorized", status: 401 };
  try {
    const db = await getDatabase(env);
    const session = await verifyStoredControlSession(db, token, sessionOptions);
    if (!session) return { error: "unauthorized", status: 401 };
    return { db, session };
  } catch (error) {
    console.error("[MIB] Creator chat session check failed:", error);
    return { error: "session_store_unavailable", status: 503 };
  }
}

async function listChatMessages(db, url, res) {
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
      "message.reply_to_message_id::text AS reply_to_message_id, message.is_edited, " +
      "sender.username, sender.first_name, sender.last_name, " +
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

    const rows = result.results || [];
    if (!after) rows.reverse();
    sendJson(res, 200, {
      ok: true,
      chatId,
      messages: rows.map(row => serializeMessage(row, chatId)),
      hasMore: rows.length === limit && !after,
    });
  } catch (error) {
    console.error("[MIB] Creator chat history failed:", error);
    sendJson(res, 503, { ok: false, error: "chat_history_unavailable" });
  }
}

async function streamChatMedia(db, env, url, res) {
  const chatId = normalizeChatId(url.searchParams.get("chatId"));
  const messageId = normalizeMessageId(url.searchParams.get("messageId"));
  if (!chatId || !messageId) {
    sendJson(res, 400, { ok: false, error: "invalid_media_query" });
    return;
  }
  try {
    const row = await db.prepare(
      "SELECT message.media_metadata FROM messages AS message " +
      "JOIN authorized_chats AS authorized ON authorized.chat_id = message.chat_id " +
      "WHERE message.chat_id = ? AND message.message_id = ?::bigint LIMIT 1"
    ).bind(chatId, messageId).first();
    const media = normalizeStoredMediaMetadata(row?.media_metadata);
    if (!media) {
      sendJson(res, 404, { ok: false, error: "media_not_found" });
      return;
    }

    const infoResponse = await fetch(
      "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN +
      "/getFile?file_id=" + encodeURIComponent(media.fileId),
      { signal: AbortSignal.timeout(20_000) },
    );
    const info = await infoResponse.json().catch(() => null);
    const filePath = info?.result?.file_path;
    if (!infoResponse.ok || info?.ok !== true || typeof filePath !== "string" ||
        !filePath || filePath.includes("..") || filePath.startsWith("/")) {
      sendJson(res, 502, { ok: false, error: "telegram_file_unavailable" });
      return;
    }

    const fileResponse = await fetch(
      "https://api.telegram.org/file/bot" + env.TELEGRAM_BOT_TOKEN + "/" + filePath,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (!fileResponse.ok || !fileResponse.body) {
      sendJson(res, 502, { ok: false, error: "telegram_file_download_failed" });
      return;
    }
    const contentType = fileResponse.headers.get("content-type") || media.mimeType || "application/octet-stream";
    const filename = String(media.fileName || (media.type === "photo" ? "photo.jpg" : "telegram-media"))
      .replace(/[\r\n"]/g, "_").slice(0, 180);
    res.statusCode = 200;
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", "inline; filename=\"" + filename + "\"");
    res.setHeader("Cache-Control", "private, no-store");
    const size = Number(fileResponse.headers.get("content-length"));
    if (Number.isSafeInteger(size) && size >= 0) res.setHeader("Content-Length", String(size));
    Readable.fromWeb(fileResponse.body).pipe(res);
  } catch (error) {
    console.error("[MIB] Creator chat media proxy failed:", error);
    if (!res.headersSent) sendJson(res, 503, { ok: false, error: "media_proxy_unavailable" });
    else res.destroy(error);
  }
}

async function claimMediaRequest(db, { requestId, actorId, chatId, hash }) {
  return db.transaction(async tx => {
    const community = await tx.prepare(
      "SELECT chat_id FROM authorized_chats WHERE chat_id = ? FOR UPDATE"
    ).bind(chatId).first();
    if (!community) return { kind: "community_not_found" };

    const existing = await tx.prepare(
      "SELECT request_id::text AS request_id, chat_id::text AS chat_id, " +
      "actor_telegram_id::text AS actor_id, text_hash, status, telegram_message_id " +
      "FROM mib_control_message_requests WHERE request_id = ?::uuid FOR UPDATE"
    ).bind(requestId).first();
    if (existing) {
      if (String(existing.chat_id) !== chatId ||
          String(existing.actor_id) !== String(actorId) || existing.text_hash !== hash) {
        return { kind: "idempotency_conflict" };
      }
      if (existing.status === "sending") {
        const stale = await tx.prepare(
          "UPDATE mib_control_message_requests SET status = 'uncertain', last_error_code = 'stale_send_claim', updated_at = NOW() " +
          "WHERE request_id = ?::uuid AND status = 'sending' AND updated_at <= NOW() - INTERVAL '90 seconds' RETURNING request_id"
        ).bind(requestId).first();
        if (stale) return { kind: "uncertain" };
      }
      return {
        kind: existing.status,
        telegramMessageId: existing.telegram_message_id == null ? null : String(existing.telegram_message_id),
      };
    }

    const pending = await tx.prepare(
      "SELECT request_id::text AS request_id FROM mib_control_message_requests " +
      "WHERE chat_id = ? AND status = 'sending' ORDER BY created_at DESC LIMIT 1 FOR UPDATE"
    ).bind(chatId).first();
    if (pending) {
      const stale = await tx.prepare(
        "UPDATE mib_control_message_requests SET status = 'uncertain', last_error_code = 'stale_send_claim', updated_at = NOW() " +
        "WHERE request_id = ?::uuid AND status = 'sending' AND updated_at <= NOW() - INTERVAL '90 seconds' RETURNING request_id"
      ).bind(pending.request_id).first();
      if (!stale) return { kind: "community_busy" };
    }

    const inserted = await tx.prepare(
      "INSERT INTO mib_control_message_requests (request_id, chat_id, actor_telegram_id, text_hash, status) " +
      "VALUES (?::uuid, ?, ?, ?, 'sending') ON CONFLICT(request_id) DO NOTHING RETURNING request_id"
    ).bind(requestId, chatId, actorId, hash).first();
    return inserted ? { kind: "claimed" } : { kind: "request_in_progress" };
  });
}

async function finishMediaRequest(db, { requestId, actorId, chatId, status, telegramMessageId = null, errorCode = null, action, details = {} }) {
  await db.transaction(async tx => {
    const updated = await tx.prepare(
      "UPDATE mib_control_message_requests SET status = ?, telegram_message_id = ?, last_error_code = ?, updated_at = NOW() " +
      "WHERE request_id = ?::uuid AND status = 'sending' RETURNING request_id"
    ).bind(status, telegramMessageId, errorCode, requestId).first();
    if (!updated) throw new Error("Media send request no longer owns its sending state");
    await tx.prepare(
      "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) VALUES (?, ?, ?, ?::jsonb)"
    ).bind(actorId, chatId, action, JSON.stringify(details)).run();
  });
}

async function sendTelegramMedia(env, chatId, file, caption, replyToMessageId) {
  const method = chooseTelegramMethod(file);
  const form = new FormData();
  form.set("chat_id", chatId);
  form.set(method.field, new Blob([file.buffer], { type: file.mimeType }), file.filename || "upload");
  if (caption) form.set("caption", caption);
  if (replyToMessageId) {
    form.set("reply_parameters", JSON.stringify({ message_id: Number(replyToMessageId), allow_sending_without_reply: true }));
  }
  const response = await fetch(
    "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method.method,
    { method: "POST", body: form, signal: AbortSignal.timeout(30_000) },
  );
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true || !result?.result?.message_id) {
    const error = new Error(result?.description || "Telegram did not accept the media");
    error.telegramRejected = true;
    error.telegramCode = String(result?.error_code || response.status).slice(0, 60);
    throw error;
  }
  return result.result;
}

function telegramReactionError(description) {
  const value = String(description || "").toLowerCase();
  if (value.includes("reaction") &&
      (value.includes("not allowed") || value.includes("not available") || value.includes("invalid"))) {
    return "reaction_not_available";
  }
  if (value.includes("message to react") || value.includes("can't be reacted") || value.includes("cannot be reacted")) {
    return "message_cannot_be_reacted";
  }
  return "telegram_api_unavailable";
}

async function setChatReaction(db, env, session, body, res) {
  const chatId = normalizeChatId(body?.chatId);
  const messageId = normalizeTelegramMessageId(body?.messageId);
  const normalized = body && Object.prototype.hasOwnProperty.call(body, "emoji")
    ? normalizeCreatorReaction(body.emoji)
    : { valid: false, emoji: null };
  if (!chatId || !messageId || !normalized.valid) {
    sendJson(res, 400, { ok: false, error: "invalid_reaction_request" });
    return;
  }
  try {
    const target = await db.prepare(
      "SELECT message.message_id FROM messages AS message " +
      "JOIN authorized_chats AS authorized ON authorized.chat_id = message.chat_id " +
      "WHERE message.chat_id = ? AND message.message_id = ?::bigint LIMIT 1"
    ).bind(chatId, messageId.text).first();
    if (!target) {
      sendJson(res, 404, { ok: false, error: "message_not_found" });
      return;
    }

    const reaction = normalized.emoji ? [{ type: "emoji", emoji: normalized.emoji }] : [];
    const response = await fetch(
      "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setMessageReaction",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId.number, reaction }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    const telegram = await response.json().catch(() => null);
    if (!response.ok || telegram?.ok !== true || telegram?.result !== true) {
      const reason = telegramReactionError(telegram?.description);
      sendJson(res, reason === "telegram_api_unavailable" ? 502 : 409, { ok: false, error: reason });
      return;
    }

    await db.transaction(async tx => {
      await tx.prepare(
        "UPDATE messages SET bot_reaction_emoji = ? WHERE chat_id = ? AND message_id = ?::bigint"
      ).bind(normalized.emoji, chatId, messageId.text).run();
      await tx.prepare(
        "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) VALUES (?, ?, ?, ?::jsonb)"
      ).bind(
        session.userId,
        chatId,
        normalized.emoji ? "manual_message_reaction_set" : "manual_message_reaction_cleared",
        JSON.stringify({ messageId: messageId.text, emoji: normalized.emoji }),
      ).run();
    });
    sendJson(res, 200, { ok: true, messageId: messageId.text, reaction: normalized.emoji });
  } catch (error) {
    console.error("[MIB] Creator chat reaction failed:", error);
    sendJson(res, 503, {
      ok: false,
      error: error.name === "TimeoutError" ? "reaction_delivery_uncertain" : "reaction_persistence_unavailable",
    });
  }
}

async function sendChatMedia(db, env, session, req, res, contentType) {
  let multipart;
  try {
    multipart = parseMultipart(await readRequestBuffer(req), contentType);
  } catch (error) {
    if (error.code === "request_too_large") {
      sendJson(res, 413, { ok: false, error: "file_too_large" });
      return;
    }
    throw error;
  }
  if (!multipart) {
    sendJson(res, 400, { ok: false, error: "invalid_media_upload" });
    return;
  }

  const chatId = normalizeChatId(multipart.fields.chatId);
  const requestId = multipart.fields.requestId;
  const caption = String(multipart.fields.caption || "").trim();
  const replyToMessageId = multipart.fields.replyToMessageId
    ? normalizeTelegramMessageId(multipart.fields.replyToMessageId)
    : null;
  if (!chatId || !isValidRequestId(requestId) || caption.length > MAX_CAPTION_LENGTH ||
      (multipart.fields.replyToMessageId && !replyToMessageId)) {
    sendJson(res, 400, { ok: false, error: "invalid_media_request" });
    return;
  }
  if (!multipart.file.buffer.length || multipart.file.buffer.length > MAX_REQUEST_BYTES - 1024) {
    sendJson(res, 413, { ok: false, error: "file_too_large" });
    return;
  }

  const method = chooseTelegramMethod(multipart.file);
  const hash = createHash("sha256")
    .update(multipart.file.buffer)
    .update("\n" + caption + "\n" + String(replyToMessageId?.text || ""))
    .digest("hex");
  const claim = await claimMediaRequest(db, {
    requestId, actorId: session.userId, chatId, hash,
  });
  if (claim.kind === "community_not_found") {
    sendJson(res, 404, { ok: false, error: "community_not_found" });
    return;
  }
  if (claim.kind === "idempotency_conflict") {
    sendJson(res, 409, { ok: false, error: "request_id_conflict" });
    return;
  }
  if (claim.kind === "sent") {
    sendJson(res, 200, { ok: true, duplicate: true, telegramMessageId: claim.telegramMessageId });
    return;
  }
  if (claim.kind === "failed") {
    sendJson(res, 409, { ok: false, error: "previous_attempt_failed" });
    return;
  }
  if (claim.kind !== "claimed") {
    sendJson(res, 409, {
      ok: false,
      error: claim.kind === "uncertain" ? "delivery_uncertain" : "community_busy",
    });
    return;
  }

  try {
    const sent = await sendTelegramMedia(
      env, chatId, multipart.file, caption, replyToMessageId?.text || null,
    );
    await storeBotMessage(db, sent, { persistHistory: true });
    await finishMediaRequest(db, {
      requestId,
      actorId: session.userId,
      chatId,
      status: "sent",
      telegramMessageId: sent.message_id,
      action: "manual_message_sent",
      details: {
        mediaType: method.method,
        fileName: multipart.file.filename,
        fileSize: multipart.file.buffer.length,
        replyToMessageId: replyToMessageId?.text || null,
        telegramMessageId: String(sent.message_id),
      },
    });
    sendJson(res, 200, { ok: true, duplicate: false, telegramMessageId: String(sent.message_id) });
  } catch (error) {
    const rejected = error.telegramRejected === true;
    const errorCode = rejected ? error.telegramCode : "delivery_outcome_unknown";
    await finishMediaRequest(db, {
      requestId,
      actorId: session.userId,
      chatId,
      status: rejected ? "failed" : "uncertain",
      errorCode,
      action: rejected ? "manual_message_failed" : "manual_message_uncertain",
      details: { errorCode, mediaType: method.method },
    });
    sendJson(res, rejected ? 502 : 503, {
      ok: false,
      error: rejected ? "telegram_rejected" : "delivery_uncertain",
    });
  }
}

export default async function handler(req, res) {
  setSecurityHeaders(res);
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }
  if (req.method === "POST" && !isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
    return;
  }

  const env = process.env;
  const auth = await authenticateRequest(req, env);
  if (auth.error) {
    sendJson(res, auth.status, { ok: false, error: auth.error });
    return;
  }

  const { db, session } = auth;
  if (req.method === "GET") {
    const url = new URL(req.url || "/", "https://control.invalid");
    if (url.searchParams.get("media") === "1") {
      await streamChatMedia(db, env, url, res);
      return;
    }
    await listChatMessages(db, url, res);
    return;
  }

  const contentType = String(req.headers?.["content-type"] || "").toLowerCase();
  try {
    if (contentType.startsWith("multipart/form-data")) {
      await sendChatMedia(db, env, session, req, res, String(req.headers?.["content-type"] || ""));
      return;
    }
    if (!contentType.startsWith("application/json")) {
      sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
      return;
    }
    const body = parseJsonBody(await readRequestBuffer(req, 8_000));
    if (!body) {
      sendJson(res, 400, { ok: false, error: "invalid_reaction_request" });
      return;
    }
    await setChatReaction(db, env, session, body, res);
  } catch (error) {
    console.error("[MIB] Creator chat request failed:", error);
    if (error.code === "request_too_large") {
      sendJson(res, 413, { ok: false, error: "file_too_large" });
      return;
    }
    if (!res.headersSent) sendJson(res, 503, { ok: false, error: "chat_request_unavailable" });
    else res.destroy(error);
  }
}
