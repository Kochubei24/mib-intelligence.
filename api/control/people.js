import { createHash } from "node:crypto";
import { appendProfileRevision } from "../../src/profile-revisions.js";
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
const MAX_PROFILE_EDIT_BODY_BYTES = 8_000;
const MAX_PROFILE_EDIT_NOTE_LENGTH = 180;
const PROFILE_EDITABLE_CATEGORIES = new Set([...PROFILE_CATEGORIES, "third_party_opinions"]);
const PROFILE_SENSITIVE_PATTERN = /(?:диагноз|депресс|тревожн(?:ое|ый|ость)|психическ\w* расстрой|болезн|заболеван|лечени|религи|вероисповед|политическ\w* взгляд|парт\w* принадлеж|национальност|этническ|раса|сексуальн\w* ориентац|сексуальн\w* жизнь|судимост|преступлен|доход|зарплат|долг\w*|кредит|точн\w* адрес|место жительств)/iu;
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

function environmentIsConfigured(env) {
  return Boolean(
    env?.DATABASE_URL &&
    env?.TELEGRAM_BOT_TOKEN &&
    /^\d+$/.test(String(env?.CREATOR_TELEGRAM_ID || "").trim()),
  );
}

function isSameOrigin(req) {
  const origin = String(req.headers?.origin || "");
  const hostHeader = req.headers?.["x-forwarded-host"] || req.headers?.host || "";
  const protocol = String(req.headers?.["x-forwarded-proto"] || "")
    .split(",")[0].trim().toLowerCase();
  const host = String(hostHeader).split(",")[0].trim().toLowerCase();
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
  if (Number.isFinite(contentLength) && contentLength > MAX_PROFILE_EDIT_BODY_BYTES) return null;
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return Buffer.byteLength(JSON.stringify(req.body), "utf8") <= MAX_PROFILE_EDIT_BODY_BYTES ? req.body : null;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_PROFILE_EDIT_BODY_BYTES) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function normalizeProfileEditText(value, maxLength) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text || text.length > maxLength || /[\u0000-\u001F\u007F]/u.test(text) || PROFILE_SENSITIVE_PATTERN.test(text)) return null;
  return text;
}

function createProfileFactId(category, value) {
  const text = String(value?.text || "").replace(/\s+/g, " ").trim();
  const sourceIds = [...new Set(
    (Array.isArray(value?.source_message_ids) ? value.source_message_ids : [])
      .map(String).filter(id => /^\d{1,19}$/.test(id)),
  )].sort();
  const authorId = category === "third_party_opinions" ? String(value?.by_user_id || "") : "";
  return createHash("sha256")
    .update([category, text, authorId, sourceIds.join(",")].join("\u0000"))
    .digest("hex")
    .slice(0, 24);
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

function normalizeFact(value, category) {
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
  const creatorEdit = value.creator_edit && typeof value.creator_edit === "object"
    ? {
        editedAt: normalizeTimestamp(value.creator_edit.edited_at),
        note: String(value.creator_edit.note || "").slice(0, MAX_PROFILE_EDIT_NOTE_LENGTH),
      }
    : null;
  return {
    text,
    confidence,
    basis,
    sourceMessageIds,
    factId: createProfileFactId(category, value),
    creatorEdit,
  };
}

function collectProfileFacts(profile) {
  const facts = {};
  const evidenceIds = new Set();
  for (const category of PROFILE_CATEGORIES) {
    const entries = Array.isArray(profile?.[category]) ? profile[category].slice(-8) : [];
    facts[category] = entries.flatMap(value => {
      const fact = normalizeFact(value, category);
      if (!fact) return [];
      for (const id of fact.sourceMessageIds.slice(-MAX_EVIDENCE_PER_FACT)) evidenceIds.add(id);
      return [fact];
    });
  }

  const opinions = Array.isArray(profile?.third_party_opinions)
    ? profile.third_party_opinions.slice(-20).flatMap(value => {
        if (!value || typeof value !== "object") return [];
        const fact = normalizeFact(value, "third_party_opinions");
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
    factId: fact.factId,
    creatorEdit: fact.creatorEdit,
    sources: fact.sourceMessageIds.slice(-MAX_EVIDENCE_PER_FACT)
      .filter(id => loadedEvidenceIds.has(id))
      .map(id => evidence[id] || {
        messageId: id,
        unavailable: true,
      }),
  };
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

function serializeProfileRevisionHistory(rows) {
  if (!Array.isArray(rows)) return [];
  const labels = {
    baseline: "Исходная редакция",
    memory_analysis: "Обновление MIB",
    creator_edit: "Исправление Творца",
    blocked_cleanup: "Очистка после блокировки",
    source_message_edited: "Пересмотр после редактирования сообщения",
    source_message_removed: "Пересмотр после удаления сообщения",
  };
  return rows.slice(0, 50).flatMap(row => {
    const revision = Number(row?.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) return [];
    const source = String(row?.change_source || "memory_analysis");
    return [{
      revision,
      source,
      label: labels[source] || "Изменение профиля",
      changedByCreator: source === "creator_edit",
      note: String(row?.change_note || "").slice(0, MAX_PROFILE_EDIT_NOTE_LENGTH),
      createdAt: normalizeTimestamp(row?.created_at),
      changes: parseJsonArray(row?.change_summary).slice(0, 20).flatMap(change => {
        if (!change || typeof change !== "object") return [];
        const category = PROFILE_EDITABLE_CATEGORIES.has(change.category)
          ? change.category
          : null;
        if (!category) return [];
        return [{
          category,
          action: ["edited", "removed", "added", "updated"].includes(change.action)
            ? change.action
            : "updated",
          before: typeof change.before === "string" ? change.before.slice(0, 240) : "",
          after: typeof change.after === "string" ? change.after.slice(0, 240) : "",
          added: Number.isSafeInteger(Number(change.added)) ? Number(change.added) : 0,
          removed: Number.isSafeInteger(Number(change.removed)) ? Number(change.removed) : 0,
        }];
      }),
    }];
  });
}

function creatorProfileResponse(profileRow, user, evidenceRows, loadedEvidenceIds, opinionAuthors, memoryState, revisionRows) {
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
      revisionHistory: serializeProfileRevisionHistory(revisionRows),
    },
    learning: {
      mode: "manual",
      lastProcessedMessageId: memoryState?.last_processed_message_id == null
        ? null
        : String(memoryState.last_processed_message_id),
      updatedAt: normalizeTimestamp(memoryState?.updated_at),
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
    "SELECT last_processed_message_id::text AS last_processed_message_id, updated_at " +
    "FROM chat_personality_memory_state WHERE chat_id = ?"
  ).bind(chatId).first();
  const revisionRows = await db.prepare(
    "SELECT revision, change_source, change_note, change_summary, created_at " +
    "FROM participant_profile_revisions WHERE chat_id = ? AND user_id = ? " +
    "ORDER BY revision DESC LIMIT 50"
  ).bind(chatId, userId).all();

  return creatorProfileResponse(
    profileRow, user, evidenceRows, evidenceIds, opinionAuthors, memoryState,
    revisionRows?.results || [],
  );
}

async function editProfileFact(db, session, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { ok: false, error: "invalid_body" } };
  }

  const action = body.action;
  if (!["edit_fact", "remove_fact"].includes(action)) {
    return { status: 400, body: { ok: false, error: "invalid_action" } };
  }
  const chatId = normalizePeopleChatId(body.chatId);
  const userId = normalizePeopleUserId(body.userId);
  const category = String(body.category || "");
  const factId = String(body.factId || "");
  const expectedRevision = Number(body.expectedRevision);
  const note = normalizeProfileEditText(body.note, MAX_PROFILE_EDIT_NOTE_LENGTH);
  const replacementText = action === "edit_fact"
    ? normalizeProfileEditText(body.replacementText, 240)
    : null;

  if (!chatId || !userId || !PROFILE_EDITABLE_CATEGORIES.has(category) ||
      !/^[a-f0-9]{24}$/.test(factId) ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
      !note || (action === "edit_fact" && !replacementText)) {
    return { status: 400, body: { ok: false, error: "invalid_profile_edit" } };
  }

  try {
    const result = await db.transaction(async tx => {
      const community = await tx.prepare(
        "SELECT chat_id FROM authorized_chats WHERE chat_id = ?"
      ).bind(chatId).first();
      if (!community) return { status: 404, error: "community_not_found" };

      const blocked = await tx.prepare(
        "SELECT user_id FROM blocked_users WHERE user_id = ?"
      ).bind(userId).first();
      if (blocked) return { status: 404, error: "participant_not_found" };

      const row = await tx.prepare(
        "SELECT profile, revision FROM participant_profiles " +
        "WHERE chat_id = ? AND user_id = ? FOR UPDATE"
      ).bind(chatId, userId).first();
      if (!row) return { status: 404, error: "profile_not_found" };

      const currentRevision = Number(row.revision);
      if (!Number.isSafeInteger(currentRevision) || currentRevision !== expectedRevision) {
        return { status: 409, error: "profile_revision_conflict", currentRevision: Number.isSafeInteger(currentRevision) ? currentRevision : null };
      }

      const profile = parseProfile(row.profile);
      const entries = Array.isArray(profile[category]) ? profile[category].slice() : [];
      const index = entries.findIndex(entry => createProfileFactId(category, entry) === factId);
      if (index < 0) return { status: 404, error: "profile_fact_not_found" };

      const previousFact = entries[index];
      const before = String(previousFact?.text || "").replace(/\s+/g, " ").trim().slice(0, 240);
      if (action === "edit_fact") {
        if (replacementText === before) return { status: 400, error: "profile_fact_unchanged" };
        entries[index] = {
          ...previousFact,
          text: replacementText,
          creator_edit: {
            by_user_id: String(session.userId),
            edited_at: new Date().toISOString(),
            note,
          },
        };
      } else {
        entries.splice(index, 1);
      }

      const nextProfile = { ...profile, [category]: entries };
      const nextRevision = currentRevision + 1;
      const changeSummary = [{
        category,
        action: action === "edit_fact" ? "edited" : "removed",
        before,
        after: action === "edit_fact" ? replacementText : "",
        ...(category === "third_party_opinions"
          ? { by_user_id: String(previousFact?.by_user_id || "") }
          : {}),
      }];

      const updated = await tx.prepare(
        "UPDATE participant_profiles SET profile = ?::jsonb, revision = ?, updated_at = NOW(), " +
        "analyzed_through_message_id = GREATEST(COALESCE(analyzed_through_message_id, 0), " +
        "COALESCE((SELECT MAX(message_id) FROM messages WHERE chat_id = participant_profiles.chat_id), 0)) " +
        "WHERE chat_id = ? AND user_id = ? AND revision = ? RETURNING revision"
      ).bind(JSON.stringify(nextProfile), nextRevision, chatId, userId, currentRevision).first();
      if (!updated) {
        return { status: 409, error: "profile_revision_conflict", currentRevision };
      }
      await appendProfileRevision(tx, {
        chatId,
        userId,
        revision: nextRevision,
        profile: nextProfile,
        source: "creator_edit",
        actorTelegramId: session.userId,
        note,
        summary: changeSummary,
      });

      await tx.prepare(
        "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
        "VALUES (?, ?, 'participant_profile_edited', ?::jsonb)"
      ).bind(session.userId, chatId, JSON.stringify({
        targetUserId: userId,
        category,
        operation: action,
        revision: nextRevision,
      })).run();

      return { status: 200, revision: nextRevision };
    });

    if (result.status !== 200) {
      return {
        status: result.status,
        body: { ok: false, error: result.error, ...(result.currentRevision ? { currentRevision: result.currentRevision } : {}) },
      };
    }
    return { status: 200, body: { ok: true, revision: result.revision } };
  } catch (error) {
    console.error("[MIB] Creator profile edit failed:", error);
    return { status: 503, body: { ok: false, error: "profile_edit_unavailable" } };
  }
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
  if (!["GET", "PATCH"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, PATCH");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  if (req.method === "PATCH" && !isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "origin_rejected" });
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

  if (req.method === "PATCH") {
    const contentType = String(req.headers?.["content-type"] || "").toLowerCase();
    if (contentType.split(";")[0].trim() !== "application/json") {
      sendJson(res, 415, { ok: false, error: "json_required" });
      return;
    }
    const body = readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "invalid_body" });
      return;
    }
    const result = await editProfileFact(db, session, body);
    sendJson(res, result.status, result.body);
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
