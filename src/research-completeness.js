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
