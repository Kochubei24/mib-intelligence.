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

export function hasIncompleteEvidence(completeness) {
  return Array.isArray(completeness?.evidenceIncompleteAspectIds) &&
    completeness.evidenceIncompleteAspectIds.length > 0;
}
