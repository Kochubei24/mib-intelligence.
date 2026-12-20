import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../src/control-auth.js";
import { verifyStoredControlSession } from "../../src/control-session-store.js";
import { getDatabase } from "../../src/vercel-runtime.js";

const PROFILE_CATEGORIES = [
  "self_reported",
  "interests",
  "communication_style",
  "values",
  "observed_behaviors",
  "personality_traits",
];

const CATEGORY_LABELS = {
  self_reported: "Собственные слова",
  interests: "Интересы",
  communication_style: "Стиль общения",
  values: "Выраженные ценности",
  observed_behaviors: "Наблюдаемое поведение",
  personality_traits: "Осторожные выводы",
};

const MAX_SEARCH_LENGTH = 80;
const MAX_EVIDENCE_MESSAGES = 180;
const MAX_EVIDENCE_PER_FACT = 6;
const MIN_SIGNED_BIGINT = -(2n ** 63n);
const MAX_SIGNED_BIGINT = (2n ** 63n) - 1n;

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

function environmentIsConfigured(env) {
  return Boolean(
    env?.DATABASE_URL &&
    env?.TELEGRAM_BOT_TOKEN &&
    /^\d+$/.test(String(env?.CREATOR_TELEGRAM_ID || "").trim()),
  );
}

function normalizeTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function normalizePeopleChatId(value) {
  const text = String(value ?? "").trim();
  if (!/^-\d{1,19}$/.test(text)) return null;
  try {
    const id = BigInt(text);
    if (id >= 0n || id < MIN_SIGNED_BIGINT) return null;
    return id.toString();
  } catch {
    return null;
  }
}

export function normalizePeopleUserId(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,19}$/.test(text)) return null;
  try {
    const id = BigInt(text);
    if (id <= 0n || id > MAX_SIGNED_BIGINT) return null;
    return id.toString();
  } catch {
    return null;
  }
}

export function normalizePeopleSearch(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001F\u007F]/g, " ").trim().replace(/^@/, "").slice(0, MAX_SEARCH_LENGTH);
}

export function serializeParticipantDirectory(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(row => {
    const userId = normalizePeopleUserId(row?.user_id);
    if (!userId) return [];
    const username = String(row?.username || "").trim().replace(/^@/, "").slice(0, 64);
    const firstName = String(row?.first_name || "").trim().slice(0, 128);
    const lastName = String(row?.last_name || "").trim().slice(0, 128);
    const displayName = [firstName, lastName].filter(Boolean).join(" ") ||
      (username ? "@" + username : "Участник");
    const messageCount = String(row?.message_count ?? "0");
    const count = /^\d+$/.test(messageCount) ? messageCount : "0";
    return [{
      userId,
      username,
      firstName,
      lastName,
      displayName,
      messageCount: count,
      lastMessageAt: normalizeTimestamp(row?.last_message_at),
      profileRevision: Number.isSafeInteger(Number(row?.profile_revision))
        ? Number(row.profile_revision)
        : 0,
      profileUpdatedAt: normalizeTimestamp(row?.profile_updated_at),
      hasProfile: row?.has_profile === true,
    }];
  });
}

function parseProfile(value) {
  if (!value) return {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function normalizeFact(value) {
  if (!value || typeof value !== "object") return null;
  const text = String(value.text || "").replace(/\s+/g, " ").trim().slice(0, 240);
  if (!text) return null;
  const confidence = ["low", "medium", "high"].includes(value.confidence)
    ? value.confidence
    : "low";
  const basis = String(value.basis || "").slice(0, 40);
  const sourceMessageIds = Array.isArray(value.source_message_ids)
    ? [...new Set(value.source_message_ids.map(String).filter(id => /^\d{1,19}$/.test(id)))].slice(-20)
    : [];
  return { text, confidence, basis, sourceMessageIds };
}

function collectProfileFacts(profile) {
  const facts = {};
  const evidenceIds = new Set();
  for (const category of PROFILE_CATEGORIES) {
    const entries = Array.isArray(profile?.[category]) ? profile[category].slice(-8) : [];
    facts[category] = entries.flatMap(value => {
      const fact = normalizeFact(value);
      if (!fact) return [];
      for (const id of fact.sourceMessageIds.slice(-MAX_EVIDENCE_PER_FACT)) evidenceIds.add(id);
      return [fact];
    });
  }

  const opinions = Array.isArray(profile?.third_party_opinions)
    ? profile.third_party_opinions.slice(-20).flatMap(value => {
        if (!value || typeof value !== "object") return [];
        const fact = normalizeFact(value);
        const byUserId = normalizePeopleUserId(value.by_user_id);
        if (!fact || !byUserId) return [];
        fact.byUserId = byUserId;
        for (const id of fact.sourceMessageIds.slice(-MAX_EVIDENCE_PER_FACT)) evidenceIds.add(id);
        return [fact];
      })
    : [];

  return { facts, opinions, evidenceIds: [...evidenceIds] };
}

export function serializeProfileEvidence(rows) {
  if (!Array.isArray(rows)) return {};
  return Object.fromEntries(rows.flatMap(row => {
    const id = String(row?.message_id ?? "");
    if (!/^\d{1,19}$/.test(id)) return [];
    const authorId = row?.user_id == null ? null : String(row.user_id);
    const username = String(row?.username || "").trim();
    const displayName = row?.sender_type === "bot"
      ? "MIB"
      : username
        ? "@" + username
        : [row?.first_name, row?.last_name].filter(Boolean).join(" ") || "Участник";
    const text = String(row?.text || "").replace(/\s+/g, " ").trim().slice(0, 360);
    return [[id, {
      messageId: id,
      date: normalizeTimestamp(row?.message_date),
      text,
      authorId,
      authorName: displayName,
      senderType: row?.sender_type === "bot" ? "bot" : "user",
    }]];
  }));
}

function attachSources(fact, evidence, loadedEvidenceIds) {
  return {
    text: fact.text,
    confidence: fact.confidence,
    basis: fact.basis,
    sources: fact.sourceMessageIds.slice(-MAX_EVIDENCE_PER_FACT)
      .filter(id => loadedEvidenceIds.has(id))
      .map(id => evidence[id] || {
        messageId: id,
        unavailable: true,
      }),
  };
}

function creatorProfileResponse(profileRow, user, evidenceRows, loadedEvidenceIds, opinionAuthors, memoryState) {
  const profile = parseProfile(profileRow?.profile);
  const collected = collectProfileFacts(profile);
  const evidence = serializeProfileEvidence(evidenceRows);
  const loadedEvidenceIdSet = new Set(loadedEvidenceIds || []);
  const authorById = new Map((opinionAuthors || []).map(row => [
    String(row.user_id),
    {
      userId: String(row.user_id),
      username: String(row.username || ""),
      displayName: [row.first_name, row.last_name].filter(Boolean).join(" ") ||
        (row.username ? "@" + row.username : "Участник"),
    },
  ]));

  const categories = Object.fromEntries(PROFILE_CATEGORIES.map(category => [
    category,
    {
      label: CATEGORY_LABELS[category],
      facts: collected.facts[category].map(fact => attachSources(fact, evidence, loadedEvidenceIdSet)),
    },
  ]));

  const thirdPartyOpinions = collected.opinions
    .filter(opinion => authorById.has(opinion.byUserId))
    .map(opinion => ({
    ...attachSources(opinion, evidence, loadedEvidenceIdSet),
    author: authorById.get(opinion.byUserId) || {
      userId: opinion.byUserId,
      username: "",
      displayName: "Участник",
    },
    verification: "unverified",
  }));

  return {
    person: {
      userId: String(user.user_id),
      username: String(user.username || ""),
      firstName: String(user.first_name || ""),
      lastName: String(user.last_name || ""),
      displayName: [user.first_name, user.last_name].filter(Boolean).join(" ") ||
        (user.username ? "@" + user.username : "Участник"),
      messageCount: String(user.message_count || "0"),
      lastMessageAt: normalizeTimestamp(user.last_message_at),
    },
    profile: {
      revision: Number(profileRow?.revision || 0),
      updatedAt: normalizeTimestamp(profileRow?.updated_at),
      analyzedThroughMessageId: profileRow?.analyzed_through_message_id == null
        ? null
        : String(profileRow.analyzed_through_message_id),
      categories,
      thirdPartyOpinions,
      hasContent: PROFILE_CATEGORIES.some(category => categories[category].facts.length > 0) ||
        thirdPartyOpinions.length > 0,
    },
    learning: {
      lastProcessedMessageId: memoryState?.last_processed_message_id == null
        ? null
        : String(memoryState.last_processed_message_id),
      needsProcessing: memoryState?.needs_processing === true,
      updatedAt: normalizeTimestamp(memoryState?.updated_at),
      nextAttemptAt: normalizeTimestamp(memoryState?.next_attempt_at),
    },
  };
}

const PEOPLE_QUERY = `
  WITH directory AS (
    SELECT message.user_id
    FROM messages AS message
    WHERE message.chat_id = ? AND message.sender_type = 'user'
    UNION
    SELECT profile.user_id
    FROM participant_profiles AS profile
    WHERE profile.chat_id = ?
  )
  SELECT
    participant.user_id::text AS user_id,
    participant.username,
    participant.first_name,
    participant.last_name,
    COALESCE(activity.message_count, 0)::text AS message_count,
    activity.last_message_at::text AS last_message_at,
    COALESCE(profile.revision, 0)::integer AS profile_revision,
    profile.updated_at AS profile_updated_at,
    (profile.user_id IS NOT NULL) AS has_profile
  FROM directory
  JOIN users AS participant ON participant.user_id = directory.user_id
  LEFT JOIN LATERAL (
    SELECT
      COUNT(message.message_id) AS message_count,
      MAX(message.message_date) AS last_message_at
    FROM messages AS message
    WHERE message.chat_id = ? AND message.user_id = participant.user_id
      AND message.sender_type = 'user'
  ) AS activity ON TRUE
  LEFT JOIN participant_profiles AS profile
    ON profile.chat_id = ? AND profile.user_id = participant.user_id
  WHERE NOT EXISTS (
      SELECT 1 FROM blocked_users AS blocked
      WHERE blocked.user_id = participant.user_id
    )
    AND (
      ? = '' OR
      participant.user_id::text = ? OR
      COALESCE(participant.username, '') ILIKE '%' || ? || '%' OR
      COALESCE(participant.first_name, '') ILIKE '%' || ? || '%' OR
      COALESCE(participant.last_name, '') ILIKE '%' || ? || '%' OR
      (COALESCE(participant.first_name, '') || ' ' || COALESCE(participant.last_name, '')) ILIKE '%' || ? || '%'
    )
  ORDER BY activity.last_message_at DESC NULLS LAST, profile.updated_at DESC NULLS LAST,
    participant.user_id ASC
  LIMIT 100
`;

function parseRequestUrl(req) {
  const host = req.headers?.host || "localhost";
  return new URL(req.url || "/", "https://" + host);
}

async function getPersonDetail(db, chatId, userId) {
  const user = await db.prepare(
    "SELECT participant.user_id::text AS user_id, participant.username, " +
    "participant.first_name, participant.last_name, " +
    "COALESCE(activity.message_count, 0)::text AS message_count, " +
    "activity.last_message_at::text AS last_message_at " +
    "FROM users AS participant " +
    "LEFT JOIN LATERAL (" +
    "SELECT COUNT(message.message_id) AS message_count, MAX(message.message_date) AS last_message_at " +
    "FROM messages AS message WHERE message.chat_id = ? AND message.user_id = participant.user_id " +
    "AND message.sender_type = 'user') AS activity ON TRUE " +
    "WHERE participant.user_id = ? " +
    "AND (EXISTS (SELECT 1 FROM messages WHERE chat_id = ? AND user_id = participant.user_id AND sender_type = 'user') " +
    "OR EXISTS (SELECT 1 FROM participant_profiles WHERE chat_id = ? AND user_id = participant.user_id)) " +
    "AND NOT EXISTS (SELECT 1 FROM blocked_users AS blocked WHERE blocked.user_id = participant.user_id)"
  ).bind(chatId, userId, chatId, chatId).first();

  if (!user) return null;

  const profileRow = await db.prepare(
    "SELECT profile, revision, analyzed_through_message_id::text AS analyzed_through_message_id, " +
    "updated_at FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
  ).bind(chatId, userId).first();

  const profile = parseProfile(profileRow?.profile);
  const collected = collectProfileFacts(profile);
  const evidenceIds = collected.evidenceIds.slice(0, MAX_EVIDENCE_MESSAGES);

  const evidenceRows = evidenceIds.length
    ? (await db.prepare(
        "SELECT message.message_id::text AS message_id, message.message_date::text AS message_date, " +
        "message.text, message.sender_type, message.user_id::text AS user_id, " +
        "author.username, author.first_name, author.last_name " +
        "FROM messages AS message LEFT JOIN users AS author ON author.user_id = message.user_id " +
        "WHERE message.chat_id = ? AND message.message_id = ANY(?::bigint[]) " +
        "AND NOT EXISTS (SELECT 1 FROM blocked_users AS blocked WHERE blocked.user_id = message.user_id) " +
        "ORDER BY message.message_date DESC LIMIT 180"
      ).bind(chatId, evidenceIds).all()).results || []
    : [];

  const opinionAuthorIds = [...new Set(collected.opinions.map(opinion => opinion.byUserId))];
  const opinionAuthors = opinionAuthorIds.length
    ? (await db.prepare(
        "SELECT user_id::text AS user_id, username, first_name, last_name FROM users " +
        "WHERE user_id = ANY(?::bigint[]) " +
        "AND NOT EXISTS (SELECT 1 FROM blocked_users AS blocked WHERE blocked.user_id = users.user_id)"
      ).bind(opinionAuthorIds).all()).results || []
    : [];

  const memoryState = await db.prepare(
    "SELECT last_processed_message_id::text AS last_processed_message_id, " +
    "needs_processing, updated_at, next_attempt_at " +
    "FROM chat_personality_memory_state WHERE chat_id = ?"
  ).bind(chatId).first();

  return creatorProfileResponse(profileRow, user, evidenceRows, evidenceIds, opinionAuthors, memoryState);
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
  if (!environmentIsConfigured(env)) {
    sendJson(res, 503, { ok: false, error: "control_unavailable" });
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

  const url = parseRequestUrl(req);
  const chatId = normalizePeopleChatId(url.searchParams.get("chatId"));
  if (!chatId) {
    sendJson(res, 400, { ok: false, error: "invalid_chat_id" });
    return;
  }

  try {
    const community = await db.prepare(
      "SELECT chat_id::text AS chat_id FROM authorized_chats WHERE chat_id = ?"
    ).bind(chatId).first();
    if (!community) {
      sendJson(res, 404, { ok: false, error: "community_not_found" });
      return;
    }

    const userId = url.searchParams.has("userId")
      ? normalizePeopleUserId(url.searchParams.get("userId"))
      : null;
    if (url.searchParams.has("userId") && !userId) {
      sendJson(res, 400, { ok: false, error: "invalid_user_id" });
      return;
    }

    if (userId) {
      const detail = await getPersonDetail(db, chatId, userId);
      if (!detail) {
        sendJson(res, 404, { ok: false, error: "participant_not_found" });
        return;
      }
      sendJson(res, 200, { ok: true, ...detail });
      return;
    }

    const query = normalizePeopleSearch(url.searchParams.get("q") || "");
    const result = await db.prepare(PEOPLE_QUERY)
      .bind(chatId, chatId, chatId, chatId, query, query, query, query, query, query).all();
    const participants = serializeParticipantDirectory(result?.results || []);
    sendJson(res, 200, {
      ok: true,
      participants,
      total: participants.length,
      search: query,
    });
  } catch (error) {
    console.error("[MIB] Control people lookup failed:", error);
    sendJson(res, 503, { ok: false, error: "people_unavailable" });
  }
}
