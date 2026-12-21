import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../src/control-auth.js";
import { checkGeminiConnection } from "../../src/ai-runtime.js";
import { getGlobalSetting, GLOBAL_SETTING_CATALOG, validateGlobalSetting } from "../../src/global-settings.js";
import { isControlSessionId, listActiveControlSessions, verifyStoredControlSession } from "../../src/control-session-store.js";
import { getDatabase } from "../../src/vercel-runtime.js";

const MAX_BODY_BYTES = 8_000;

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function secure(res) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Vary", "Cookie, Origin");
}

function cookie(req) {
  for (const part of String(req.headers?.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index >= 0 && part.slice(0, index).trim() === CONTROL_SESSION_COOKIE) return part.slice(index + 1).trim();
  }
  return "";
}

function isSameOrigin(req) {
  const origin = String(req.headers?.origin || "");
  const host = String(req.headers?.["x-forwarded-host"] || req.headers?.host || "").split(",")[0].trim().toLowerCase();
  const protocol = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  if (!origin || !host || protocol !== "https") return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function readBody(req) {
  const contentLength = Number(req.headers?.["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) return null;
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return Buffer.byteLength(JSON.stringify(req.body), "utf8") <= MAX_BODY_BYTES ? req.body : null;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function environmentReady(env) {
  return Boolean(
    env?.DATABASE_URL &&
    env?.TELEGRAM_BOT_TOKEN &&
    /^\d+$/.test(String(env?.CREATOR_TELEGRAM_ID || "").trim()),
  );
}

function safeCount(value) {
  const count = Number(value ?? 0);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

async function readDatabaseHealth(db) {
  try {
    await db.prepare("SELECT 1 AS ok").first();
    return { status: "ok" };
  } catch {
    return { status: "error" };
  }
}

async function readGeminiHealth(env) {
  try {
    const result = await checkGeminiConnection(env);
    return {
      status: !result.configured ? "not_configured" : result.ok ? "ok" : "error",
      model: result.model || null,
      apiAccess: result.apiAccess ? {
        ok: result.apiAccess.ok === true,
        httpStatus: Number.isSafeInteger(result.apiAccess.status) ? result.apiAccess.status : null,
        durationMs: safeCount(result.apiAccess.durationMs),
      } : null,
      generation: result.generation ? {
        ok: result.generation.ok === true,
        httpStatus: Number.isSafeInteger(result.generation.status) ? result.generation.status : null,
        durationMs: safeCount(result.generation.durationMs),
        skipped: result.generation.skipped === true,
      } : null,
    };
  } catch {
    return { status: "error", apiAccess: null, generation: null };
  }
}

async function readTelegramWebhookHealth(botToken) {
  try {
    const response = await fetch("https://api.telegram.org/bot" + botToken + "/getWebhookInfo", {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.ok !== true || !payload?.result) return { status: "error" };
    return {
      status: payload.result.url ? "ok" : "not_configured",
      configured: Boolean(payload.result.url),
      pendingUpdates: safeCount(payload.result.pending_update_count),
    };
  } catch {
    return { status: "error" };
  }
}

export async function readQueueHealth(db) {
  try {
    const row = await db.prepare(
      "SELECT " +
      "(SELECT COUNT(*) FROM mib_telegram_update_tasks AS task " +
      "WHERE task.status IN ('processing','prepared','delivering','blocked') " +
      "AND EXISTS (SELECT 1 FROM authorized_chats AS allowed WHERE allowed.chat_id = task.chat_id))::text AS incoming_pending, " +
      "(SELECT COUNT(*) FROM history_analysis_jobs AS job " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = job.chat_id " +
      "WHERE job.status IN ('queued','running','completed','sending'))::text AS history_pending, " +
      "(SELECT COUNT(*) FROM history_analysis_job_notifications AS notice " +
      "JOIN history_analysis_jobs AS job ON job.id = notice.job_id " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = job.chat_id " +
      "WHERE notice.status IN ('pending','sending'))::text AS notifications_pending"
    ).first();
    return {
      status: "ok",
      incomingPending: safeCount(row?.incoming_pending),
      historyPending: safeCount(row?.history_pending),
      notificationsPending: safeCount(row?.notifications_pending),
    };
  } catch {
    return {
      status: "error",
      incomingPending: null,
      historyPending: null,
      notificationsPending: null,
    };
  }
}

async function readSettings(db) {
  const settings = {};
  for (const [key, definition] of Object.entries(GLOBAL_SETTING_CATALOG)) {
    settings[key] = {
      ...definition,
      value: await getGlobalSetting(db, key),
    };
  }
  return settings;
}

async function saveSetting(db, session, key, value) {
  const normalized = validateGlobalSetting(key, value);
  if (normalized === null) return { ok: false, status: 400, error: "invalid_setting" };
  await db.transaction(async tx => {
    await tx.prepare(
      "INSERT INTO control_global_settings (setting_key, setting_value, updated_by) " +
      "VALUES (?, ?::jsonb, ?) " +
      "ON CONFLICT(setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, " +
      "updated_by = EXCLUDED.updated_by, updated_at = NOW()"
    ).bind(key, JSON.stringify(normalized), session.userId).run();
    await tx.prepare(
      "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
      "VALUES (?, NULL, 'global_setting_updated', ?::jsonb)"
    ).bind(session.userId, JSON.stringify({ key, value: normalized })).run();
  });
  return { ok: true, setting: { key, value: normalized } };
}

async function revokeSession(db, session, targetSessionId) {
  if (!isControlSessionId(targetSessionId) || targetSessionId.toLowerCase() === session.sessionId.toLowerCase()) {
    return { ok: false, status: 400, error: "invalid_session_id" };
  }
  const revoked = await db.transaction(async tx => {
    const result = await tx.prepare(
      "UPDATE control_sessions SET revoked_at = NOW() " +
      "WHERE session_id = ?::uuid AND user_id = ? AND revoked_at IS NULL AND expires_at > NOW() " +
      "RETURNING session_id::text AS session_id"
    ).bind(targetSessionId, session.userId).all();
    if (!result.results?.length) return false;
    await tx.prepare(
      "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
      "VALUES (?, NULL, 'control_session_revoked', ?::jsonb)"
    ).bind(session.userId, JSON.stringify({ sessionId: targetSessionId, reason: "creator_action" })).run();
    return true;
  });
  return revoked
    ? { ok: true }
    : { ok: false, status: 404, error: "session_not_found" };
}

async function revokeOtherSessions(db, session) {
  return db.transaction(async tx => {
    const result = await tx.prepare(
      "UPDATE control_sessions SET revoked_at = NOW() " +
      "WHERE user_id = ? AND session_id <> ?::uuid AND revoked_at IS NULL AND expires_at > NOW() " +
      "RETURNING session_id"
    ).bind(session.userId, session.sessionId).all();
    const count = (result.results || []).length;
    if (count > 0) {
      await tx.prepare(
        "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
        "VALUES (?, NULL, 'control_sessions_revoked', ?::jsonb)"
      ).bind(session.userId, JSON.stringify({ count })).run();
    }
    return count;
  });
}

export default async function handler(req, res) {
  // The Agent Core lab must not expose live Telegram or Control API handlers.
  if (process.env.VERCEL_ENV === "preview" && process.env.AGENT_LAB_ENABLED === "1") {
    res.statusCode = 404;
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end("Not Found");
    return;
  }
  secure(res);
  if (!["GET", "POST"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, POST");
    return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
  }
  const env = process.env;
  if (!environmentReady(env)) return sendJson(res, 503, { ok: false, error: "not_configured" });
  if (req.method === "POST" && !isSameOrigin(req)) {
    return sendJson(res, 403, { ok: false, error: "origin_rejected" });
  }

  const sessionToken = cookie(req);
  const sessionOptions = { botToken: process.env.TELEGRAM_BOT_TOKEN, creatorId: process.env.CREATOR_TELEGRAM_ID };
  if (!verifyControlSession(sessionToken, sessionOptions)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
  let db;
  try {
    db = await getDatabase(env);
  } catch {
    return sendJson(res, 503, { ok: false, error: "database_unavailable" });
  }
  let session;
  try { session = await verifyStoredControlSession(db, sessionToken, sessionOptions); }
  catch { return sendJson(res, 503, { ok: false, error: "session_store_unavailable" }); }
  if (!session) return sendJson(res, 401, { ok: false, error: "unauthorized" });

  if (req.method === "GET") {
    try {
      const [sessions, database, gemini, telegram, queues, settings] = await Promise.all([
        listActiveControlSessions(db, session.userId, session.sessionId),
        readDatabaseHealth(db),
        readGeminiHealth(env),
        readTelegramWebhookHealth(env.TELEGRAM_BOT_TOKEN),
        readQueueHealth(db),
        readSettings(db),
      ]);
      return sendJson(res, 200, {
        ok: true,
        currentSessionId: session.sessionId,
        sessions,
        services: { database, gemini, telegram, queues },
        settings,
      });
    } catch {
      return sendJson(res, 503, { ok: false, error: "security_snapshot_unavailable" });
    }
  }

  if (!String(req.headers?.["content-type"] || "").toLowerCase().startsWith("application/json")) {
    return sendJson(res, 415, { ok: false, error: "json_required" });
  }
  const body = readBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return sendJson(res, 400, { ok: false, error: "invalid_body" });
  }

  try {
    if (body.action === "revoke_session") {
      const result = await revokeSession(db, session, String(body.sessionId || ""));
      return sendJson(res, result.ok ? 200 : result.status, result);
    }
    if (body.action === "revoke_others") {
      const count = await revokeOtherSessions(db, session);
      return sendJson(res, 200, { ok: true, revokedCount: count });
    }
    if (body.action === "save_setting") {
      const result = await saveSetting(db, session, String(body.key || ""), body.value);
      return sendJson(res, result.ok ? 200 : result.status, result);
    }
    return sendJson(res, 400, { ok: false, error: "unknown_action" });
  } catch {
    return sendJson(res, 503, { ok: false, error: "security_action_failed" });
  }
}
