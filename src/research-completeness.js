export function summarizeAspectCompleteness(sectionCompleteness, coverage = []) {
  const incomplete = coverage.filter(aspect =>
    aspect?.status !== "verified" || aspect?.requiresFollowUp !== false
  );
  return {
    ...sectionCompleteness,
    evidenceCompleteAspectCount: Math.max(0, coverage.length - incomplete.length),
    evidenceIncompleteAspectIds: incomplete.map(aspect => String(aspect.id)),
  };
}

export function hasAdequateSourceSample({
  matchedCount = 0,
  sampledMessageCount = 0,
  verifiedSourceCount = 0,
} = {}) {
  const matched = Math.max(0, Math.floor(Number(matchedCount) || 0));
  const sampled = Math.max(0, Math.floor(Number(sampledMessageCount) || 0));
  const verified = Math.max(0, Math.floor(Number(verifiedSourceCount) || 0));
  const evidencePoolCount = Math.max(matched, sampled);
  // The search tool deliberately samples large result sets. Do not demand
  // that every matching message be opened; require at least half of the
  // available sample, with a cap of five verified sources for broad aspects.
  const requiredSourceCount = Math.min(5, Math.max(2, Math.ceil(evidencePoolCount / 2)));
  return verified >= requiredSourceCount;
}

export function selectFairSourceIds({
  aspectIds = [],
  candidateIdsByAspect = {},
  verifiedSourceIds = [],
  limit = 15,
} = {}) {
  const verified = new Set([...verifiedSourceIds].map(String));
  const queues = new Map(aspectIds.map(aspectId => {
    const key = String(aspectId);
    const values = candidateIdsByAspect instanceof Map
      ? candidateIdsByAspect.get(key)
      : candidateIdsByAspect?.[key];
    return [key, [...new Set((Array.isArray(values) ? values : []).map(String))]];
  }));
  const selected = [];
  const selectedSet = new Set();
  const maxCount = Math.max(0, Math.min(15, Math.floor(Number(limit) || 0)));

  while (selected.length < maxCount) {
    let foundCandidate = false;
    for (const aspectId of aspectIds) {
      const queue = queues.get(String(aspectId)) || [];
      while (queue.length) {
        const id = queue.shift();
        if (verified.has(id) || selectedSet.has(id)) continue;
        selectedSet.add(id);
        selected.push(id);
        foundCandidate = true;
        break;
      }
      if (selected.length >= maxCount) break;
    }
    if (!foundCandidate) break;
  }

  return selected;
}

export function hasIncompleteEvidence(completeness) {
  return Array.isArray(completeness?.evidenceIncompleteAspectIds) &&
    completeness.evidenceIncompleteAspectIds.length > 0;
}

const GENERIC_ASPECT_TERMS = new Set([
  "имя", "название", "изменить", "поменять", "назвать", "обсуждение", "вопрос",
  "участник", "помощник", "бот", "игра", "чат", "команда", "команды", "сообщение",
  "предложение", "сделать", "использовать", "способ", "как", "кто", "что", "новый",
  "старый", "проект", "работа", "задача", "задачи", "вариант", "тема", "общение",
  "ответ", "ответы", "взаимодействие", "функция", "функции", "роль", "автор",
]);

function normalizeAspectEvidenceText(value) {
  return String(value || "").toLocaleLowerCase("ru").replace(/ё/gu, "е").replace(/[’‘]/gu, "'");
}

function hasExactTerm(text, term) {
  const normalizedTerm = normalizeAspectEvidenceText(term).trim();
  if (!normalizedTerm) return false;
  if (normalizedTerm.startsWith("/")) return text.includes(normalizedTerm);
  const words = normalizedTerm.match(/[\p{L}\p{N}_]+/gu) || [];
  const sourceWords = new Set(text.split(/[^\p{L}\p{N}_]+/u));
  if (words.length > 1) {
    const meaningfulWords = words.filter(word =>
      (word.length > 3 || /^\d{3,}$/u.test(word) || ["api", "llm", "usd", "gpu", "ai"].includes(word)) &&
      !GENERIC_ASPECT_TERMS.has(word)
    );
    return meaningfulWords.length > 0 && meaningfulWords.every(word => sourceWords.has(word));
  }
  const word = words[0] || normalizedTerm;
  if (word.length <= 3 && !["api", "llm", "usd", "gpu", "ai"].includes(word)) return false;
  return sourceWords.has(word);
}

/**
 * A lexical search hit is only a candidate. This deterministic gate checks
 * whether the opened source actually belongs to the requested aspect.
 * Known Archero helper aspects use narrow semantic anchors because words like
 * "имя", "Советник", or "поменять" produce many unrelated archive matches.
 */
export function isResearchSourceRelevantToAspect(source, aspect) {
  if (!source || !aspect) return false;
  const text = normalizeAspectEvidenceText(source.text);
  if (!text.trim()) return false;

  const aspectId = String(aspect.id || "");
  if (aspectId === "bot_presentation") {
    return /archero\s*2|archero[_\s-]*helper(?:[_\s-]*bot)?|помощник.{0,60}(?:archero|арчеро|игр)|(?:archero|арчеро).{0,60}помощник/iu.test(text);
  }
  if (aspectId === "interaction_commands") {
    return /\/(?:summary|stats|me|fix|help)\b|archero[_\s-]*helper(?:[_\s-]*bot)?|ответом\s+на\s+(?:его\s+)?сообщени|(?:спросить|обратиться).{0,80}советник|советник.{0,80}(?:спросить|обратиться)|не\s+(?:нужно|надо).{0,50}тегать.{0,50}(?:сообщени|спросить)/iu.test(text);
  }
  if (aspectId === "display_name") {
    return /archero[_\s-]*support|(?:подпис|переимен).{0,70}(?:бот|советник|archero)|(?:имя|назван).{0,55}(?:советник|бот|archero)|(?:советник|бот).{0,55}(?:имя|назван)|советник.{0,40}неочевид/iu.test(text);
  }

  const terms = Array.isArray(aspect.searchTerms) ? aspect.searchTerms : [];
  const distinctiveTerms = terms
    .map(term => normalizeAspectEvidenceText(term).trim())
    .filter(term => {
      if (!term) return false;
      const words = term.match(/[\p{L}\p{N}_]+/gu) || [];
      if (words.length > 1) return words.some(word =>
        (word.length > 3 || ["api", "llm", "usd", "gpu", "ai"].includes(word)) &&
        !GENERIC_ASPECT_TERMS.has(word)
      );
      const word = words[0] || term;
      return (word.length > 3 || ["api", "llm", "usd", "gpu", "ai"].includes(word)) &&
        !GENERIC_ASPECT_TERMS.has(word);
    });
  if (distinctiveTerms.length) return distinctiveTerms.some(term => hasExactTerm(text, term));

  if (aspect.pattern instanceof RegExp) {
    aspect.pattern.lastIndex = 0;
    return aspect.pattern.test(text);
  }
  return true;
}
