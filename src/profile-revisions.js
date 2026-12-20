export const PROFILE_REVISION_LIMIT = 50;

const PROFILE_FIELDS = [
  "self_reported",
  "interests",
  "communication_style",
  "values",
  "observed_behaviors",
  "personality_traits",
  "third_party_opinions",
];

function normalizedFactKey(value) {
  return [
    String(value?.basis || ""),
    String(value?.by_user_id || ""),
    String(value?.text || "").replace(/\\s+/g, " ").trim().toLocaleLowerCase("ru-RU"),
    [...new Set((Array.isArray(value?.source_message_ids) ? value.source_message_ids : []).map(String))].sort().join(","),
  ].join("\\u0000");
}

export function summarizeProfileChanges(previousValue, nextValue) {
  const previous = previousValue && typeof previousValue === "object" ? previousValue : {};
  const next = nextValue && typeof nextValue === "object" ? nextValue : {};
  const changes = [];

  for (const category of PROFILE_FIELDS) {
    const before = Array.isArray(previous[category]) ? previous[category] : [];
    const after = Array.isArray(next[category]) ? next[category] : [];
    const beforeKeys = new Set(before.map(normalizedFactKey));
    const afterKeys = new Set(after.map(normalizedFactKey));
    const removed = before.filter(item => !afterKeys.has(normalizedFactKey(item))).length;
    const added = after.filter(item => !beforeKeys.has(normalizedFactKey(item))).length;
    if (removed || added) {
      changes.push({ category, added, removed, countBefore: before.length, countAfter: after.length });
    }
  }

  return changes.slice(0, PROFILE_FIELDS.length);
}

export async function appendProfileRevision(tx, {
  chatId,
  userId,
  revision,
  profile,
  source,
  actorTelegramId = null,
  note = "",
  summary = [],
  limit = PROFILE_REVISION_LIMIT,
}) {
  const safeLimit = Math.max(1, Math.min(PROFILE_REVISION_LIMIT, Math.trunc(Number(limit)) || PROFILE_REVISION_LIMIT));
  await tx.prepare(
    "INSERT INTO participant_profile_revisions " +
    "(chat_id, user_id, revision, profile_snapshot, change_source, changed_by, change_note, change_summary) " +
    "VALUES (?, ?, ?, ?::jsonb, ?, ?, ?, ?::jsonb)"
  ).bind(
    String(chatId),
    String(userId),
    revision,
    JSON.stringify(profile),
    source,
    actorTelegramId == null ? null : String(actorTelegramId),
    String(note || "").replace(/[\\u0000-\\u001F\\u007F]/g, " ").slice(0, 240),
    JSON.stringify(Array.isArray(summary) ? summary.slice(0, 20) : []),
  ).run();

  await tx.prepare(
    "DELETE FROM participant_profile_revisions AS old " +
    "WHERE old.chat_id = ? AND old.user_id = ? AND old.revision NOT IN (" +
    "SELECT revision FROM participant_profile_revisions " +
    "WHERE chat_id = ? AND user_id = ? ORDER BY revision DESC LIMIT ?)"
  ).bind(String(chatId), String(userId), String(chatId), String(userId), safeLimit).run();

  return revision;
}
