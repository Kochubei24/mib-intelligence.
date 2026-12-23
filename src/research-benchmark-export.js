export const RESEARCH_BENCHMARK_EXPORT_SCHEMA_VERSION = 1;
export const MAX_BENCHMARK_EXPORT_SOURCES = 120;
export const MAX_BENCHMARK_EXPORT_SOURCE_TEXT = 5_000;

function aspectIdsFor(evidenceAspectMap, messageId) {
  const value = evidenceAspectMap instanceof Map
    ? evidenceAspectMap.get(String(messageId))
    : evidenceAspectMap?.[String(messageId)];
  if (value instanceof Set) return [...value].map(String);
  return Array.isArray(value) ? value.map(String) : [];
}

/**
 * Return only complete source messages that were explicitly opened and verified.
 * Search snippets, truncated texts, unknown message IDs and user/chat identifiers
 * are intentionally excluded as structured records. Source text itself is kept
 * verbatim and may contain identifiers; the resulting packet remains private.
 */
export function collectVerifiedBenchmarkSources(
  evidenceById,
  evidenceAspectMap = null,
  { maxSources = MAX_BENCHMARK_EXPORT_SOURCES } = {},
) {
  const entries = evidenceById instanceof Map
    ? [...evidenceById.entries()]
    : Array.isArray(evidenceById)
      ? evidenceById.map(item => [String(item?.message_id ?? ""), item])
      : evidenceById && typeof evidenceById === "object"
        ? Object.entries(evidenceById)
        : [];
  const safeLimit = Math.max(1, Math.min(
    MAX_BENCHMARK_EXPORT_SOURCES,
    Math.trunc(Number(maxSources)) || MAX_BENCHMARK_EXPORT_SOURCES,
  ));
  return entries
    .map(([id, source]) => ({ id: String(source?.message_id ?? id), source }))
    .filter(({ id, source }) =>
      /^\d{1,20}$/u.test(id) &&
      source?.verified === true &&
      source?.text_truncated !== true &&
      typeof source?.text === "string" &&
      source.text.trim().length > 0 &&
      source.text.length <= MAX_BENCHMARK_EXPORT_SOURCE_TEXT &&
      typeof source?.author === "string" &&
      source.author.trim().length > 0
    )
    .sort((left, right) => Number(left.id) - Number(right.id))
    .slice(0, safeLimit)
    .map(({ id, source }) => ({
      message_id: id,
      author: String(source.author).slice(0, 160),
      sender_type: source.sender_type === "bot" || source.sender_type === "user"
        ? source.sender_type
        : "unknown",
      date: source.date == null ? null : String(source.date).slice(0, 60),
      text: String(source.text),
      verified: true,
      aspectIds: aspectIdsFor(evidenceAspectMap, id),
    }));
}

export function buildResearchBenchmarkExport({
  mode,
  question,
  answer,
  result = {},
  verifiedSources = [],
} = {}) {
  const normalizedMode = String(mode || "");
  if (!["history", "production_single", "multi_history"].includes(normalizedMode)) {
    throw new TypeError("Benchmark exports are available only for history research modes.");
  }
  if (!String(question || "").trim()) {
    throw new TypeError("A benchmark export requires the original question.");
  }
  const sources = (Array.isArray(verifiedSources) ? verifiedSources : [])
    .filter(source =>
      /^\d{1,20}$/u.test(String(source?.message_id ?? "")) &&
      source?.verified === true &&
      source?.text_truncated !== true &&
      typeof source?.text === "string" &&
      source.text.trim().length > 0 &&
      source.text.length <= MAX_BENCHMARK_EXPORT_SOURCE_TEXT &&
      typeof source?.author === "string" &&
      source.author.trim().length > 0
    )
    .slice(0, MAX_BENCHMARK_EXPORT_SOURCES)
    .map(source => ({
      message_id: String(source.message_id),
      author: String(source.author).slice(0, 160),
      sender_type: source.sender_type === "bot" || source.sender_type === "user"
        ? source.sender_type
        : "unknown",
      date: source.date == null ? null : String(source.date).slice(0, 60),
      text: String(source.text),
      verified: true,
      aspectIds: Array.isArray(source.aspectIds) ? source.aspectIds.map(String) : [],
    }));

  return {
    schemaVersion: RESEARCH_BENCHMARK_EXPORT_SCHEMA_VERSION,
    mode: normalizedMode,
    question: String(question).trim().slice(0, 1_500),
    answer: String(answer || "").slice(0, 30_000),
    researchStatus: result.researchStatus || null,
    coverage: Array.isArray(result.coverage) ? result.coverage : [],
    verifiedSources: sources,
    citationValidation: result.citationValidation || null,
    claimAudit: result.claimAudit || null,
    semanticAudit: result.semanticAudit || null,
    semanticCoverage: Array.isArray(result.semanticCoverage) ? result.semanticCoverage : [],
    criteriaAudit: Array.isArray(result.criteriaAudit) ? result.criteriaAudit : [],
    coordinatorOutputDiagnostics: result.coordinatorOutputDiagnostics || null,
    taskPlan: result.taskPlan || null,
    sourceExport: {
      includedVerifiedSourceCount: sources.length,
      maxSourceCount: MAX_BENCHMARK_EXPORT_SOURCES,
      note: "Only complete, fully opened and verified source messages are included. No structured chat_id or Telegram user_id fields are added; message text may itself contain identifiers, so keep the packet private.",
    },
  };
}
