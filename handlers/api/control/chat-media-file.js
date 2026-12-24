import { Readable } from "node:stream";
import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../../src/control-auth.js";
import { verifyStoredControlSession } from "../../../src/control-session-store.js";
import { getDatabase } from "../../../src/vercel-runtime.js";
import { normalizeStoredMediaMetadata } from "../../../src/message-media.js";

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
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

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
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

    const apiUrl = "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN +
      "/getFile?file_id=" + encodeURIComponent(media.fileId);
    const fileInfoResponse = await fetch(apiUrl, { signal: AbortSignal.timeout(20_000) });
    const fileInfo = await fileInfoResponse.json().catch(() => null);
    const filePath = fileInfo?.result?.file_path;
    if (!fileInfoResponse.ok || fileInfo?.ok !== true || typeof filePath !== "string" ||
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

    const contentType = fileResponse.headers.get("content-type") ||
      media.mimeType || "application/octet-stream";
    const safeName = String(media.fileName || (media.type === "photo" ? "photo.jpg" : "telegram-media"))
      .replace(/[\r\n"]/g, "_").slice(0, 180);
    res.statusCode = 200;
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", "inline; filename=\"" + safeName + "\"");
    res.setHeader("Cache-Control", "private, no-store");
    const fileSize = Number(fileResponse.headers.get("content-length"));
    if (Number.isSafeInteger(fileSize) && fileSize >= 0) res.setHeader("Content-Length", String(fileSize));
    Readable.fromWeb(fileResponse.body).pipe(res);
  } catch (error) {
    console.error("[MIB] Control chat media proxy failed:", error);
    if (!res.headersSent) sendJson(res, 503, { ok: false, error: "media_proxy_unavailable" });
    else res.destroy(error);
  }
}
