import { verifyControlSession } from "./control-auth.js";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isControlSessionId(value) {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

export async function saveControlSession(db, session, userId, userAgent = "") {
  if (!session || !isControlSessionId(session.sessionId) ||
      !Number.isSafeInteger(session.expiresAt) || String(userId || "") === "") {
    throw new TypeError("Invalid creator session record");
  }
  await db.prepare(
    "INSERT INTO control_sessions (session_id, user_id, expires_at, user_agent) " +
    "VALUES (?::uuid, ?, to_timestamp(?), ?)"
  ).bind(
    session.sessionId,
    String(userId),
    session.expiresAt,
    Array.from(String(userAgent || "")).map(character => { const code = character.charCodeAt(0); return code < 0x20 || code === 0x7f ? " " : character; }).join("").slice(0, 240),
  ).run();
}

export async function verifyStoredControlSession(db, token, options = {}) {
  const signed = verifyControlSession(token, options);
  if (!signed || !isControlSessionId(signed.sessionId)) return null;
  try {
    const row = await db.prepare(
      "SELECT session_id::text AS session_id FROM control_sessions " +
      "WHERE session_id = ?::uuid AND user_id = ? AND revoked_at IS NULL AND expires_at > NOW()"
    ).bind(signed.sessionId, signed.userId).first();
    return row ? signed : null;
  } catch {
    return null;
  }
}

export async function listActiveControlSessions(db, userId, currentSessionId) {
  const result = await db.prepare(
    "SELECT session_id::text AS session_id, created_at::text AS created_at, " +
    "expires_at::text AS expires_at, user_agent FROM control_sessions " +
    "WHERE user_id = ? AND revoked_at IS NULL AND expires_at > NOW() " +
    "ORDER BY created_at DESC LIMIT 50"
  ).bind(String(userId)).all();
  return (result.results || []).map(row => ({
    sessionId: String(row.session_id),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    userAgent: String(row.user_agent || "").slice(0, 240),
    isCurrent: String(row.session_id) === String(currentSessionId),
  }));
}

export async function pruneControlSessions(db, { limit = 1_000 } = {}) {
  const safeLimit = Math.max(1, Math.min(5_000, Math.trunc(limit) || 1_000));
  const result = await db.prepare(
    "WITH stale AS (" +
    "SELECT session_id FROM control_sessions " +
    "WHERE expires_at < NOW() - INTERVAL '30 days' " +
    "OR revoked_at < NOW() - INTERVAL '30 days' " +
    "ORDER BY COALESCE(revoked_at, expires_at) ASC, session_id ASC LIMIT ?) " +
    "DELETE FROM control_sessions AS session USING stale " +
    "WHERE session.session_id = stale.session_id RETURNING session.session_id"
  ).bind(safeLimit).all();
  return (result.results || []).length;
}
