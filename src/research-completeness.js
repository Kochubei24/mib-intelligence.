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
  const samplePoolCount = Math.min(
    matched > 0 ? matched : sampled,
    sampled > 0 ? sampled : matched,
  );
  // The search tool deliberately samples large result sets. Do not demand
  // that every matching message be opened; require a representative,
  // source-verified sample, with a cap for very broad aspects.
  const requiredSourceCount = Math.min(5, Math.max(2, Math.ceil(samplePoolCount / 2)));
  return verified >= requiredSourceCount;
}

export function hasIncompleteEvidence(completeness) {
  return Array.isArray(completeness?.evidenceIncompleteAspectIds) &&
    completeness.evidenceIncompleteAspectIds.length > 0;
}
