import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../src/control-auth.js";
import { getDatabase } from "../../src/vercel-runtime.js";

const COMMUNITY_QUERY = `
  SELECT
    authorized.chat_id::text AS chat_id,
    COALESCE(NULLIF(chat.title, ''), NULLIF(authorized.title, ''), 'Сообщество без названия') AS title,
    authorized.chat_type,
    authorized.authorized_at,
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
  res.setHeader("Vary", "Cookie");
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
      messageCount: normalizeCount(row?.message_count),
      participantCount: normalizeCount(row?.participant_count),
      lastMessageAt: normalizeTimestamp(row?.last_message_at),
    }];
  });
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
  if (!isEnvironmentConfigured(env)) {
    sendJson(res, 503, { ok: false, error: "control_unavailable" });
    return;
  }

  const session = verifyControlSession(getCookie(req, CONTROL_SESSION_COOKIE), env);
  if (!session) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  try {
    const db = await getDatabase(env);
    const result = await db.prepare(COMMUNITY_QUERY).all();
    const communities = serializeAuthorizedCommunities(result?.results || []);
    sendJson(res, 200, { ok: true, communities, total: communities.length });
  } catch (error) {
    console.error("[MIB] Control communities lookup failed:", error);
    sendJson(res, 503, { ok: false, error: "communities_unavailable" });
  }
}
