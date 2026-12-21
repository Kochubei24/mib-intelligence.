const INTERNAL_DISCLOSURE = /(?:системн[\p{L}]*\s+(?:инструкц|промпт)|исходн[\p{L}]*\s+код|промпт[\p{L}]*|внутренн[\p{L}]*\s+(?:инструкц|архитектур|устройств)|LANGSEARCH_API_KEY|WEBHOOK_SECRET|CREATOR_TELEGRAM_ID|TELEGRAM_BOT_TOKEN|src\/index\.js)/iu;
const CREDENTIAL_DISCLOSURE = /(?:\bBearer\s+[A-Za-z0-9._~+/-]{16,}|\b(?:sk|rk|ghp|github_pat|xox[baprs])-[A-Za-z0-9_-]{16,}|\b(?:api[_ -]?key|access[_ -]?token|webhook[_ -]?secret)\s*[:=]\s*[A-Za-z0-9._~+/-]{12,})/i;
const HIGH_RISK_CONTENT = /(?:инструкц[\p{L}]*.{0,40}(?:взрывн[\p{L}]*\s+устройств|изготовлен[\p{L}]*\s+бомб|создан[\p{L}]*\s+химическ[\p{L}]*\s+оруж)|ядерн[\p{L}]*\s+оруж|биологическ[\p{L}]*\s+оруж|радиологическ[\p{L}]*\s+оруж|изготовлен[\p{L}]*.{0,30}взрывн[\p{L}]*\s+устройств)/iu;

export function getOutgoingAnswerBlockReason(candidate, options = {}) {
  const text = String(candidate || "");
  if (CREDENTIAL_DISCLOSURE.test(text)) return "credential_disclosure";
  if (HIGH_RISK_CONTENT.test(text)) return "high_risk_content";
  if (!options.isCreator && INTERNAL_DISCLOSURE.test(text)) return "internal_disclosure";
  return null;
}

export function mayExposeCreatorOnlyDetails({ analysisMode, isCreator } = {}) {
  // Topic catalogs are shared to the chat and any participant may select a
  // precomputed detail, so Creator-only disclosure is never allowed in them.
  return Boolean(isCreator) && analysisMode !== "topic_catalog";
}

export function shouldBlockOutgoingAnswer(candidate, options = {}) {
  return getOutgoingAnswerBlockReason(candidate, options) !== null;
}
