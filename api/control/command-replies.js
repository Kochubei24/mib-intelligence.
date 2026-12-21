import { createHash } from "node:crypto";
import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../src/control-auth.js";
import { verifyStoredControlSession } from "../../src/control-session-store.js";
import {
  COMMAND_REPLY_CATALOG, normalizeCommandReplyTemplate, renderCommandReplyTemplate,
} from "../../src/command-replies.js";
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
function sameOrigin(req) {
  const origin = String(req.headers?.origin || "");
  const host = String(req.headers?.["x-forwarded-host"] || req.headers?.host || "").split(",")[0].trim().toLowerCase();
  const protocol = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  if (!origin || !host || protocol !== "https") return false;
  try { const parsed = new URL(origin); return parsed.protocol === "https:" && parsed.host.toLowerCase() === host; }
  catch { return false; }
}
function readBody(req) {
  const length = Number(req.headers?.["content-length"]);
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return Buffer.byteLength(JSON.stringify(req.body), "utf8") <= MAX_BODY_BYTES ? req.body : null;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
function environmentReady(env) {
  return Boolean(env?.DATABASE_URL && env?.TELEGRAM_BOT_TOKEN && /^\d+$/.test(String(env?.CREATOR_TELEGRAM_ID || "")));
}
function samples(key) {
  return COMMAND_REPLY_CATALOG[key].defaults.variables;
}
function serialize(key, saved) {
  const definition = COMMAND_REPLY_CATALOG[key];
  const template = normalizeCommandReplyTemplate(saved?.template, key) || definition.defaults.template;
  return {
    key, label: definition.label, description: definition.description,
    variables: definition.variables,
    template, isCustomized: Boolean(saved?.template && template === saved.template),
    preview: renderCommandReplyTemplate(template, samples(key)),
  };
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
  if (!["GET", "POST"].includes(req.method)) {
    res.setHeader("Allow", "GET, POST"); return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
  }
  if (!environmentReady(process.env)) return sendJson(res, 503, { ok: false, error: "not_configured" });
  const sessionToken = cookie(req);
  const sessionOptions = { botToken: process.env.TELEGRAM_BOT_TOKEN, creatorId: process.env.CREATOR_TELEGRAM_ID };
  if (!verifyControlSession(sessionToken, sessionOptions)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
  let db;
  try { db = await getDatabase(); }
  catch { return sendJson(res, 503, { ok: false, error: "database_unavailable" }); }
  let session;
  try { session = await verifyStoredControlSession(db, sessionToken, sessionOptions); }
  catch { return sendJson(res, 503, { ok: false, error: "session_store_unavailable" }); }
  if (!session) return sendJson(res, 401, { ok: false, error: "unauthorized" });

  if (req.method === "GET") {
    try {
      const result = await db.prepare("SELECT command_key, template FROM command_reply_templates ORDER BY command_key").all();
      const saved = new Map((result.results || []).map(row => [row.command_key, row]));
      return sendJson(res, 200, {
        ok: true,
        replies: Object.keys(COMMAND_REPLY_CATALOG).map(key => serialize(key, saved.get(key))),
      });
    } catch {
      return sendJson(res, 503, { ok: false, error: "command_replies_unavailable" });
    }
  }

  if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: "origin_rejected" });
  if (!String(req.headers?.["content-type"] || "").toLowerCase().startsWith("application/json")) {
    return sendJson(res, 415, { ok: false, error: "json_required" });
  }
  const body = readBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) return sendJson(res, 400, { ok: false, error: "invalid_body" });
  const key = typeof body.key === "string" ? body.key : "";
  const definition = COMMAND_REPLY_CATALOG[key];
  if (!definition) return sendJson(res, 400, { ok: false, error: "unknown_command_reply" });
  const template = normalizeCommandReplyTemplate(body.template, key);
  if (!template) return sendJson(res, 400, { ok: false, error: "invalid_template" });

  if (body.action === "preview") {
    return sendJson(res, 200, { ok: true, preview: renderCommandReplyTemplate(template, samples(key)) });
  }
  if (body.action !== "save") return sendJson(res, 400, { ok: false, error: "invalid_action" });

  try {
    await db.transaction(async tx => {
      await tx.prepare(
        "INSERT INTO command_reply_templates (command_key, template, updated_by) VALUES (?, ?, ?) " +
        "ON CONFLICT(command_key) DO UPDATE SET template = EXCLUDED.template, updated_by = EXCLUDED.updated_by, updated_at = NOW()"
      ).bind(key, template, session.userId).run();
      const digest = createHash("sha256").update(template, "utf8").digest("hex").slice(0, 16);
      await tx.prepare(
        "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) VALUES (?, NULL, 'command_reply_updated', ?::jsonb)"
      ).bind(session.userId, JSON.stringify({ commandKey: key, templateHash: digest })).run();
    });
    return sendJson(res, 200, { ok: true, reply: serialize(key, { template }) });
  } catch {
    return sendJson(res, 503, { ok: false, error: "command_reply_save_failed" });
  }
}
