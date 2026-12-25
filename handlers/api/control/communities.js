import { createHash } from "node:crypto";
import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../../src/control-auth.js";
import { verifyStoredControlSession } from "../../../src/control-session-store.js";
import { TelegramApiError, sendTelegramMessage } from "../../../src/telegram.js";
import { getDatabase } from "../../../src/vercel-runtime.js";

const COMMUNITY_QUERY = `
  SELECT
    authorized.chat_id::text AS chat_id,
    COALESCE(NULLIF(chat.title, ''), NULLIF(authorized.title, ''), 'Сообщество без названия') AS title,
    authorized.chat_type,
    authorized.authorized_at,
    authorized.responses_paused,
    authorized.slash_commands_enabled,
    COALESCE(activity.message_count, 0)::text AS message_count,
    COALESCE(activity.participant_count, 0)::text AS participant_count,
    activity.last_message_at
  FROM authorized_chats AS authorized
  LEFT JOIN chats AS chat
    ON chat.chat_id = authorized.chat_id
  LEFT JOIN LATERAL (
    SELECT
      COUNT(*) AS message_count,
      COUNT(DISTINCT user_id) FILTER (WHERE sender_type = 'user') AS participant_count,
      MAX(message_date) AS last_message_at
    FROM messages
    WHERE chat_id = authorized.chat_id
  ) AS activity ON TRUE
  ORDER BY authorized.authorized_at DESC, authorized.chat_id DESC
`;

const MAX_REQUEST_BYTES = 24_000;
const MAX_MANUAL_MESSAGE_LENGTH = 3_500;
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
  const header = String(req.headers?.cookie || "");
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function isSameOrigin(req) {
  const origin = String(req.headers?.origin || "");
  const hostHeader = req.headers?.["x-forwarded-host"] || req.headers?.host || "";
  const protocolHeader = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const host = String(hostHeader).split(",")[0].trim().toLowerCase();
  if (!origin || !host || protocolHeader !== "https") return false;

  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

export async function readBody(req) {
  const contentLength = Number(req.headers?.["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) return null;

  if (req.body != null) {
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      const encoded = JSON.stringify(req.body);
      return Buffer.byteLength(encoded, "utf8") <= MAX_REQUEST_BYTES ? req.body : null;
    }
    if (Buffer.isBuffer(req.body) || typeof req.body === "string") {
      const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
      if (Buffer.byteLength(raw, "utf8") > MAX_REQUEST_BYTES) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    }
    return null;
  }

  // Nitro's Node route may expose the incoming request as a stream without
  // pre-populating req.body. Read that stream just as the chat route does.
  const chunks = [];
  let totalBytes = 0;
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > MAX_REQUEST_BYTES) return null;
      chunks.push(buffer);
    }
  } catch {
    return null;
  }

  const raw = Buffer.concat(chunks, totalBytes).toString("utf8");
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isEnvironmentConfigured(env) {
  return Boolean(
    env?.DATABASE_URL &&
    env?.TELEGRAM_BOT_TOKEN &&
    /^\d+$/.test(String(env?.CREATOR_TELEGRAM_ID || "").trim()),
  );
}

function normalizeCount(value) {
  const text = String(value ?? "0");
  return /^\d+$/.test(text) ? text : "0";
}

function normalizeTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function serializeAuthorizedCommunities(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(row => {
    const chatId = String(row?.chat_id ?? "");
    if (!/^-?\d+$/.test(chatId)) return [];

    const title = String(row?.title || "").trim();
    const chatType = row?.chat_type === "supergroup" ? "supergroup" : "group";
    return [{
      chatId,
      title: title.slice(0, 256) || "Сообщество без названия",
      chatType,
      authorizedAt: String(row?.authorized_at || ""),
      responsesPaused: row?.responses_paused === true,
      slashCommandsEnabled: row?.slash_commands_enabled === true,
      messageCount: normalizeCount(row?.message_count),
      participantCount: normalizeCount(row?.participant_count),
      lastMessageAt: normalizeTimestamp(row?.last_message_at),
    }];
  });
}

export function normalizeControlChatId(value) {
  const text = String(value ?? "").trim();
  if (!/^-\d{1,19}$/.test(text)) return null;
  try {
    const id = BigInt(text);
    if (id >= 0n || id < MIN_CHAT_ID) return null;
    return id.toString();
  } catch {
    return null;
  }
}

export function normalizeManualMessage(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (!text || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text)) return null;
  if (text.length > MAX_MANUAL_MESSAGE_LENGTH) return null;
  return text;
}

export function normalizeReplyToMessageId(value) {
  if (value == null || value === "") return null;
  const text = String(value).trim();
  if (!/^\d{1,10}$/.test(text)) return null;
  try { const id = BigInt(text); return id > 0n && id <= 2_147_483_647n ? text : null; } catch { return null; }
}

export function escapeTelegramHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

export function isValidControlRequestId(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function writeAuditEvent(db, { actorId, chatId, action, details = {} }) {
  await db.prepare(
    "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
    "VALUES (?, ?, ?, ?::jsonb)"
  ).bind(actorId, chatId, action, JSON.stringify(details)).run();
}

async function setCommunityResponsePause(db, actorId, chatId, paused) {
  return db.transaction(async tx => {
    const current = await tx.prepare(
      "SELECT responses_paused FROM authorized_chats WHERE chat_id = ? FOR UPDATE"
    ).bind(chatId).first();
    if (!current) return null;

    const previous = current.responses_paused === true;
    if (previous !== paused) {
      await tx.prepare(
        "UPDATE authorized_chats SET responses_paused = ? WHERE chat_id = ?"
      ).bind(paused, chatId).run();
      await tx.prepare(
        "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
        "VALUES (?, ?, ?, ?::jsonb)"
      ).bind(
        actorId,
        chatId,
        paused ? "community_responses_paused" : "community_responses_resumed",
        JSON.stringify({ responsesPaused: paused }),
      ).run();
    }

    return { responsesPaused: paused, changed: previous !== paused };
  });
}

async function setCommunitySlashCommandsEnabled(db, actorId, chatId, enabled) {
  return db.transaction(async tx => {
    const current = await tx.prepare(
      "SELECT slash_commands_enabled FROM authorized_chats WHERE chat_id = ? FOR UPDATE"
    ).bind(chatId).first();
    if (!current) return null;

    const previous = current.slash_commands_enabled === true;
    if (previous !== enabled) {
      await tx.prepare(
        "UPDATE authorized_chats SET slash_commands_enabled = ? WHERE chat_id = ?"
      ).bind(enabled, chatId).run();
      await tx.prepare(
        "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
        "VALUES (?, ?, ?, ?::jsonb)"
      ).bind(
        actorId,
        chatId,
        enabled ? "community_slash_commands_enabled" : "community_slash_commands_disabled",
        JSON.stringify({ slashCommandsEnabled: enabled }),
      ).run();
    }

    return { slashCommandsEnabled: enabled, changed: previous !== enabled };
  });
}

async function claimManualMessageRequest(db, { requestId, actorId, chatId, textHash }) {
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
      if (
        String(existing.chat_id) !== String(chatId) ||
        String(existing.actor_id) !== String(actorId) ||
        existing.text_hash !== textHash
      ) {
        return { kind: "idempotency_conflict" };
      }

      if (existing.status === "sending") {
        const stale = await tx.prepare(
          "UPDATE mib_control_message_requests SET status = 'uncertain', " +
          "last_error_code = 'stale_send_claim', updated_at = NOW() " +
          "WHERE request_id = ?::uuid AND status = 'sending' " +
          "AND updated_at <= NOW() - INTERVAL '90 seconds' RETURNING request_id"
        ).bind(requestId).first();
        if (stale) {
          await tx.prepare(
            "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
            "VALUES (?, ?, 'manual_message_uncertain', ?::jsonb)"
          ).bind(
            existing.actor_id,
            chatId,
            JSON.stringify({ errorCode: "stale_send_claim", requestId }),
          ).run();
          return { kind: "uncertain" };
        }
      }

      return {
        kind: existing.status,
        requestId: existing.request_id,
        matchesRequest: true,
        telegramMessageId: existing.telegram_message_id == null ? null : String(existing.telegram_message_id),
      };
    }

    // Do not permit a second manual send to start while an earlier request for
    // this community still has a live sending claim.
    const pending = await tx.prepare(
      "SELECT request_id::text AS request_id, actor_telegram_id::text AS actor_id, text_hash " +
      "FROM mib_control_message_requests WHERE chat_id = ? AND status = 'sending' " +
      "ORDER BY created_at DESC LIMIT 1 FOR UPDATE"
    ).bind(chatId).first();
    if (pending) {
      const stale = await tx.prepare(
        "UPDATE mib_control_message_requests SET status = 'uncertain', " +
        "last_error_code = 'stale_send_claim', updated_at = NOW() " +
        "WHERE request_id = ?::uuid AND status = 'sending' " +
        "AND updated_at <= NOW() - INTERVAL '90 seconds' RETURNING request_id"
      ).bind(pending.request_id).first();
      if (stale) {
        await tx.prepare(
          "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
          "VALUES (?, ?, 'manual_message_uncertain', ?::jsonb)"
        ).bind(
          pending.actor_id,
          chatId,
          JSON.stringify({ errorCode: "stale_send_claim", requestId: pending.request_id }),
        ).run();
        return { kind: "uncertain" };
      }
      const matchesRequest =
        String(pending.actor_id) === String(actorId) && pending.text_hash === textHash;
      return {
        kind: matchesRequest ? "sending" : "community_busy",
        requestId: pending.request_id,
        matchesRequest,
      };
    }

    const inserted = await tx.prepare(
      "INSERT INTO mib_control_message_requests " +
      "(request_id, chat_id, actor_telegram_id, text_hash, status) " +
      "VALUES (?::uuid, ?, ?, ?, 'sending') " +
      "ON CONFLICT(request_id) DO NOTHING RETURNING request_id"
    ).bind(requestId, chatId, actorId, textHash).first();
    return inserted ? { kind: "claimed" } : { kind: "request_in_progress", requestId };
  });
}

async function finishManualMessageRequest(db, {
  requestId,
  actorId,
  chatId,
  status,
  telegramMessageId = null,
  errorCode = null,
  auditAction,
  details = {},
}) {
  await db.transaction(async tx => {
    const updated = await tx.prepare(
      "UPDATE mib_control_message_requests SET status = ?, telegram_message_id = ?, " +
      "last_error_code = ?, updated_at = NOW() " +
      "WHERE request_id = ?::uuid AND status = 'sending' RETURNING request_id"
    ).bind(status, telegramMessageId, errorCode, requestId).first();
    if (!updated) throw new Error("Manual message request no longer owns its sending state");

    await tx.prepare(
      "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
      "VALUES (?, ?, ?, ?::jsonb)"
    ).bind(actorId, chatId, auditAction, JSON.stringify(details)).run();
  });
}

async function handleManualMessage(db, env, session, body, res) {
  const chatId = normalizeControlChatId(body.chatId);
  const requestId = body.requestId;
  const text = normalizeManualMessage(body.text);
  const replyToMessageId = body.replyToMessageId == null
    ? null
    : normalizeReplyToMessageId(body.replyToMessageId);
  if (!chatId || !isValidControlRequestId(requestId) || !text ||
      (body.replyToMessageId != null && !replyToMessageId)) {
    sendJson(res, 400, { ok: false, error: "invalid_manual_message" });
    return;
  }

  const textHash = createHash("sha256")
    .update(text, "utf8")
    .update("\nreply:" + String(replyToMessageId || ""))
    .digest("hex");
  const claim = await claimManualMessageRequest(db, {
    requestId,
    actorId: session.userId,
    chatId,
    textHash,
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
    sendJson(res, 200, {
      ok: true,
      duplicate: true,
      telegramMessageId: claim.telegramMessageId,
    });
    return;
  }
  if (claim.kind === "sending") {
    const response = { ok: false, error: "request_in_progress" };
    if (claim.matchesRequest && claim.requestId) response.requestId = claim.requestId;
    sendJson(res, 409, response);
    return;
  }
  if (claim.kind === "community_busy") {
    sendJson(res, 409, { ok: false, error: "community_busy" });
    return;
  }
  if (claim.kind === "uncertain") {
    sendJson(res, 409, { ok: false, error: "delivery_uncertain" });
    return;
  }
  if (claim.kind === "failed") {
    sendJson(res, 409, { ok: false, error: "previous_attempt_failed" });
    return;
  }
  if (claim.kind !== "claimed") {
    sendJson(res, 409, { ok: false, error: "request_unavailable" });
    return;
  }

  try {
    // The manual action intentionally ignores responses_paused. Only automatic
    // webhook replies are paused; this Creator action remains available.
    const sent = await sendTelegramMessage(
      { ...env, DB: db },
      chatId,
      escapeTelegramHtml(text),
      replyToMessageId ? Number(replyToMessageId) : null,
      { persistHistory: true },
    );
    if (sent?.message_id == null) throw new Error("Telegram returned no message identifier");

    await finishManualMessageRequest(db, {
      requestId,
      actorId: session.userId,
      chatId,
      status: "sent",
      telegramMessageId: sent.message_id,
      auditAction: "manual_message_sent",
      details: {
        characters: text.length,
        telegramMessageId: String(sent.message_id),
        replyToMessageId: replyToMessageId || null,
      },
    });
    sendJson(res, 200, {
      ok: true,
      duplicate: false,
      telegramMessageId: String(sent.message_id),
    });
  } catch (error) {
    console.error("[MIB] Creator manual message send or history persistence failed:", error);
    const rejected = error instanceof TelegramApiError;
    const status = rejected ? "failed" : "uncertain";
    const errorCode = rejected
      ? String(error.errorCode || error.httpStatus || "telegram_rejected").slice(0, 60)
      : "delivery_outcome_unknown";

    await finishManualMessageRequest(db, {
      requestId,
      actorId: session.userId,
      chatId,
      status,
      errorCode,
      auditAction: rejected ? "manual_message_failed" : "manual_message_uncertain",
      details: { errorCode },
    });

    sendJson(res, rejected ? 502 : 503, {
      ok: false,
      error: rejected ? "telegram_rejected" : "delivery_uncertain",
    });
  }
}

export default async function handler(req, res) {
  setSecurityHeaders(res);

  if (!["GET", "POST"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, POST");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  const env = process.env;
  if (!isEnvironmentConfigured(env)) {
    sendJson(res, 503, { ok: false, error: "control_unavailable" });
    return;
  }

  if (req.method === "POST" && !isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
    return;
  }

  const sessionToken = getCookie(req, CONTROL_SESSION_COOKIE);
  const sessionOptions = { botToken: env.TELEGRAM_BOT_TOKEN, creatorId: env.CREATOR_TELEGRAM_ID };
  if (!verifyControlSession(sessionToken, sessionOptions)) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  let db;
  try {
    db = await getDatabase(env);
  } catch {
    sendJson(res, 503, { ok: false, error: "database_unavailable" });
    return;
  }
  let session;
  try { session = await verifyStoredControlSession(db, sessionToken, sessionOptions); }
  catch {
    sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
    return;
  }
  if (!session) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  try {
    if (req.method === "GET") {
      const result = await db.prepare(COMMUNITY_QUERY).all();
      const communities = serializeAuthorizedCommunities(result?.results || []);
      sendJson(res, 200, { ok: true, communities, total: communities.length });
      return;
    }

    const contentType = String(req.headers?.["content-type"] || "").toLowerCase();
    if (contentType.split(";")[0].trim() !== "application/json") {
      sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
      return;
    }

    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "invalid_request" });
      return;
    }

    if (body.action === "set_response_pause") {
      const chatId = normalizeControlChatId(body.chatId);
      if (!chatId || typeof body.paused !== "boolean") {
        sendJson(res, 400, { ok: false, error: "invalid_pause_request" });
        return;
      }
      const result = await setCommunityResponsePause(db, session.userId, chatId, body.paused);
      if (!result) {
        sendJson(res, 404, { ok: false, error: "community_not_found" });
        return;
      }
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (body.action === "set_slash_commands_enabled") {
      const chatId = normalizeControlChatId(body.chatId);
      if (!chatId || typeof body.enabled !== "boolean") {
        sendJson(res, 400, { ok: false, error: "invalid_slash_commands_request" });
        return;
      }
      const result = await setCommunitySlashCommandsEnabled(db, session.userId, chatId, body.enabled);
      if (!result) {
        sendJson(res, 404, { ok: false, error: "community_not_found" });
        return;
      }
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (body.action === "send_message") {
      await handleManualMessage(db, env, session, body, res);
      return;
    }

    sendJson(res, 400, { ok: false, error: "unknown_action" });
  } catch (error) {
    console.error("[MIB] Control communities request failed:", error);
    sendJson(res, 503, { ok: false, error: "control_action_unavailable" });
  }
}
