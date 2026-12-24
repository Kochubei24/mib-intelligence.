import { createHash } from "node:crypto";
import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../../src/control-auth.js";
import { verifyStoredControlSession } from "../../../src/control-session-store.js";
import { getDatabase } from "../../../src/vercel-runtime.js";
import { storeBotMessage } from "../../../src/message-memory.js";

export const config = { api: { bodyParser: false } };

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_CAPTION_LENGTH = 900;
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
  } catch { return false; }
}

function normalizeChatId(value) {
  const text = String(value ?? "").trim();
  if (!/^-\d{1,19}$/.test(text)) return null;
  try {
    const id = BigInt(text);
    return id < 0n && id >= MIN_CHAT_ID ? id.toString() : null;
  } catch { return null; }
}

function normalizeMessageId(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,20}$/.test(text)) return null;
  try { return BigInt(text) > 0n ? text : null; } catch { return null; }
}

async function readRequestBuffer(req) {
  const declaredLength = Number(req.headers?.["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    const error = new Error("file_too_large");
    error.code = "file_too_large";
    throw error;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_REQUEST_BYTES) {
      const error = new Error("file_too_large");
      error.code = "file_too_large";
      throw error;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

function parseMultipart(buffer, contentType) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = String(boundaryMatch?.[1] || boundaryMatch?.[2] || "").trim();
  if (!boundary || boundary.length > 200) return null;
  const delimiter = Buffer.from("--" + boundary);
  const separator = Buffer.from("\r\n" + "--" + boundary);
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
      file = { filename: filename.replace(/[\\/\r\n"]/g, "_").slice(0, 180), mimeType, buffer: body };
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
      name.endsWith(".jpeg") || name.endsWith(".png")) {
    return { method: "sendPhoto", field: "photo" };
  }
  if (mime === "video/mp4" || name.endsWith(".mp4")) {
    return { method: "sendVideo", field: "video" };
  }
  if (mime === "audio/ogg" || mime === "audio/opus" || name.endsWith(".ogg") || name.endsWith(".opus")) {
    return { method: "sendVoice", field: "voice" };
  }
  if (mime === "audio/mpeg" || mime === "audio/mp4" || name.endsWith(".mp3") || name.endsWith(".m4a")) {
    return { method: "sendAudio", field: "audio" };
  }
  return { method: "sendDocument", field: "document" };
}

async function claimMediaRequest(db, { requestId, actorId, chatId, hash }) {
  return db.transaction(async tx => {
    const community = await tx.prepare(
      "SELECT chat_id FROM authorized_chats WHERE chat_id = ? FOR UPDATE"
    ).bind(chatId).first();
    if (!community) return { kind: "community_not_found" };

    const existing = await tx.prepare(
      "SELECT request_id::text AS request_id, chat_id::text AS chat_id, actor_telegram_id::text AS actor_id, " +
      "text_hash, status, telegram_message_id FROM mib_control_message_requests " +
      "WHERE request_id = ?::uuid FOR UPDATE"
    ).bind(requestId).first();
    if (existing) {
      if (String(existing.chat_id) !== chatId || String(existing.actor_id) !== actorId || existing.text_hash !== hash) {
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
        requestId: existing.request_id,
        telegramMessageId: existing.telegram_message_id == null ? null : String(existing.telegram_message_id),
      };
    }

    const pending = await tx.prepare(
      "SELECT request_id::text AS request_id, actor_telegram_id::text AS actor_id FROM mib_control_message_requests " +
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

export default async function handler(req, res) {
  setSecurityHeaders(res);
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }
  if (!isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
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

  try {
    const contentType = String(req.headers?.["content-type"] || "");
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
      return;
    }
    const body = parseMultipart(await readRequestBuffer(req), contentType);
    if (!body) {
      sendJson(res, 400, { ok: false, error: "invalid_media_upload" });
      return;
    }

    const chatId = normalizeChatId(body.fields.chatId);
    const requestId = body.fields.requestId;
    const caption = String(body.fields.caption || "").trim();
    const replyToMessageId = body.fields.replyToMessageId ? normalizeMessageId(body.fields.replyToMessageId) : null;
    if (!chatId || !isValidRequestId(requestId) || caption.length > MAX_CAPTION_LENGTH ||
        (body.fields.replyToMessageId && !replyToMessageId)) {
      sendJson(res, 400, { ok: false, error: "invalid_media_request" });
      return;
    }
    if (!body.file.buffer.length || body.file.buffer.length > MAX_REQUEST_BYTES - 1024) {
      sendJson(res, 413, { ok: false, error: "file_too_large" });
      return;
    }

    const method = chooseTelegramMethod(body.file);
    const hash = createHash("sha256")
      .update(body.file.buffer)
      .update("\n" + caption + "\n" + String(replyToMessageId || ""))
      .digest("hex");
    const claim = await claimMediaRequest(db, { requestId, actorId: session.userId, chatId, hash });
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
      sendJson(res, 409, { ok: false, error: claim.kind === "uncertain" ? "delivery_uncertain" : "community_busy" });
      return;
    }

    try {
      const sent = await sendTelegramMedia(env, chatId, body.file, caption, replyToMessageId);
      await storeBotMessage(db, sent, { persistHistory: true });
      await finishMediaRequest(db, {
        requestId, actorId: session.userId, chatId, status: "sent",
        telegramMessageId: sent.message_id, action: "manual_message_sent",
        details: {
          mediaType: method.method,
          fileName: body.file.filename,
          fileSize: body.file.buffer.length,
          replyToMessageId: replyToMessageId || null,
          telegramMessageId: String(sent.message_id),
        },
      });
      sendJson(res, 200, { ok: true, duplicate: false, telegramMessageId: String(sent.message_id) });
    } catch (error) {
      const rejected = error.telegramRejected === true;
      const errorCode = rejected ? error.telegramCode : "delivery_outcome_unknown";
      await finishMediaRequest(db, {
        requestId, actorId: session.userId, chatId,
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
  } catch (error) {
    if (error.code === "file_too_large") {
      sendJson(res, 413, { ok: false, error: "file_too_large" });
      return;
    }
    console.error("[MIB] Creator media send failed:", error);
    if (!res.headersSent) sendJson(res, 503, { ok: false, error: "media_send_unavailable" });
  }
}
