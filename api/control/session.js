import {
  CONTROL_SESSION_COOKIE,
  CONTROL_SESSION_TTL_SECONDS,
  createControlSession,
  verifyControlSession,
} from "../../src/control-auth.js";
import { getDatabase } from "../../src/vercel-runtime.js";
import { saveControlSession, verifyStoredControlSession } from "../../src/control-session-store.js";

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

function readBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
  if (typeof raw !== "string" || raw.length > 12_000) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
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
  setSecurityHeaders(res);

  if (!["GET", "POST", "DELETE"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, POST, DELETE");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  const env = process.env;
  if (!environmentIsConfigured(env)) {
    sendJson(res, 503, { ok: false, error: "control_unavailable" });
    return;
  }

  if ((req.method === "POST" || req.method === "DELETE") && !isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
    return;
  }

  let createdSession = null;
  if (req.method === "GET" || req.method === "DELETE") {
    const signed = verifyControlSession(getCookie(req, CONTROL_SESSION_COOKIE), {
      botToken: env.TELEGRAM_BOT_TOKEN,
      creatorId: env.CREATOR_TELEGRAM_ID,
    });
    if (!signed) {
      if (req.method === "DELETE") clearSessionCookie(res);
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
  } else {
    const contentType = String(req.headers?.["content-type"] || "").toLowerCase();
    if (!contentType.includes("application/json")) {
      sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
      return;
    }
    const body = readBody(req);
    if (!body || typeof body.initData !== "string") {
      sendJson(res, 400, { ok: false, error: "invalid_request" });
      return;
    }
    createdSession = createControlSession(body.initData, {
      botToken: env.TELEGRAM_BOT_TOKEN,
      creatorId: env.CREATOR_TELEGRAM_ID,
    });
    if (!createdSession) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
  }

  let db;
  try {
    db = await getDatabase(env);
  } catch {
    sendJson(res, 503, { ok: false, error: "database_unavailable" });
    return;
  }

  if (req.method === "GET") {
    let session;
    try {
      session = await verifyStoredControlSession(db, getCookie(req, CONTROL_SESSION_COOKIE), {
        botToken: env.TELEGRAM_BOT_TOKEN,
        creatorId: env.CREATOR_TELEGRAM_ID,
      });
    } catch {
      sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
      return;
    }
    if (!session) {
      clearSessionCookie(res);
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      user: { label: "Творец" },
      expiresAt: session.expiresAt,
      sessionId: session.sessionId,
    });
    return;
  }

  if (req.method === "DELETE") {
    let session;
    try {
      session = await verifyStoredControlSession(db, getCookie(req, CONTROL_SESSION_COOKIE), {
        botToken: env.TELEGRAM_BOT_TOKEN,
        creatorId: env.CREATOR_TELEGRAM_ID,
      });
    } catch {
      sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
      return;
    }
    if (!session) {
      clearSessionCookie(res);
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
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
    clearSessionCookie(res);
    res.statusCode = 204;
    res.end();
    return;
  }

  try {
    await saveControlSession(db, createdSession, env.CREATOR_TELEGRAM_ID, req.headers?.["user-agent"]);
  } catch {
    sendJson(res, 503, { ok: false, error: "session_creation_failed" });
    return;
  }

  res.setHeader(
    "Set-Cookie",
    CONTROL_SESSION_COOKIE + "=" + createdSession.token +
      "; Max-Age=" + CONTROL_SESSION_TTL_SECONDS +
      "; Path=/api/control; HttpOnly; Secure; SameSite=Strict",
  );
  sendJson(res, 200, {
    ok: true,
    user: { label: "Творец" },
    expiresAt: createdSession.expiresAt,
    sessionId: createdSession.sessionId,
  });
}
