import {
  CONTROL_SESSION_COOKIE,
  verifyControlSession,
} from "../../src/control-auth.js";
import { getDatabase } from "../../src/vercel-runtime.js";
import { verifyStoredControlSession } from "../../src/control-session-store.js";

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

function isSameOrigin(req) {
  const origin = String(req.headers?.origin || "");
  if (!origin) return false;

  const forwardedHost = req.headers?.["x-forwarded-host"] || req.headers?.host || "";
  const requestHost = String(forwardedHost).split(",")[0].trim().toLowerCase();
  const protocol = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  if (!requestHost || protocol !== "https") return false;

  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === requestHost;
  } catch {
    return false;
  }
}

function getCookie(req, name) {
  const cookieHeader = String(req.headers?.cookie || "");
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function clearSessionCookie(res) {
  res.setHeader(
    "Set-Cookie",
    CONTROL_SESSION_COOKIE + "=; Max-Age=0; Path=/api/control; HttpOnly; Secure; SameSite=Strict",
  );
}

function environmentIsConfigured(env) {
  return Boolean(
    env?.DATABASE_URL &&
    env?.TELEGRAM_BOT_TOKEN &&
    /^\d+$/.test(String(env?.CREATOR_TELEGRAM_ID || "").trim()),
  );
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
  setSecurityHeaders(res);

  if (!["GET", "DELETE"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, DELETE");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  const env = process.env;
  if (!environmentIsConfigured(env)) {
    sendJson(res, 503, { ok: false, error: "control_unavailable" });
    return;
  }

  if (req.method === "DELETE" && !isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
    return;
  }

  const sessionToken = getCookie(req, CONTROL_SESSION_COOKIE);
  const sessionOptions = {
    botToken: env.TELEGRAM_BOT_TOKEN,
    creatorId: env.CREATOR_TELEGRAM_ID,
  };
  if (!verifyControlSession(sessionToken, sessionOptions)) {
    if (req.method === "DELETE") clearSessionCookie(res);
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
  try {
    session = await verifyStoredControlSession(db, sessionToken, sessionOptions);
  } catch {
    sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
    return;
  }
  if (!session) {
    if (req.method === "DELETE") clearSessionCookie(res);
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  if (req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      user: { label: "Творец" },
      expiresAt: session.expiresAt,
      sessionId: session.sessionId,
    });
    return;
  }

  try {
    await db.transaction(async tx => {
      await tx.prepare(
        "UPDATE control_sessions SET revoked_at = NOW() " +
        "WHERE session_id = ?::uuid AND user_id = ? AND revoked_at IS NULL"
      ).bind(session.sessionId, session.userId).run();
      await tx.prepare(
        "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
        "VALUES (?, NULL, 'control_session_revoked', ?::jsonb)"
      ).bind(session.userId, JSON.stringify({ sessionId: session.sessionId, reason: "logout" })).run();
    });
  } catch {
    sendJson(res, 503, { ok: false, error: "session_revocation_failed" });
    return;
  }

  clearSessionCookie(res);
  res.statusCode = 204;
  res.end();
}
