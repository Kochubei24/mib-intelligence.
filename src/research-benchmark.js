function normalizeText(value) {
  return String(value || "")
    .toLocaleLowerCase("ru")
    .replace(/ё/gu, "е")
    .replace(/[\p{P}\p{S}\s]+/gu, "");
}

function normalizeAuthor(value) {
  return String(value || "")
    .trim()
    .toLocaleLowerCase("ru")
    .replace(/^@/u, "")
    .replace(/[\s\u200b]+/gu, "");
}

function toSourceMap(value) {
  if (value instanceof Map) {
    return new Map([...value].map(([id, source]) => [String(id), source]));
  }
  if (Array.isArray(value)) {
    return new Map(value
      .filter(source => source && source.message_id != null)
      .map(source => [String(source.message_id), source]));
  }
  return new Map();
}

/**
 * Scores a research run against a human-authored benchmark case.
 *
 * This deliberately reports structural evidence quality separately from
 * semantic entailment. A structurally complete result is not a full accuracy
 * pass until a semantic claim-support evaluator has been implemented.
 */
export function scoreResearchBenchmarkCase({
  benchmarkCase,
  coverage = [],
  verifiedSources = [],
  citationValidation = null,
  claimAudit = null,
  semanticAudit = null,
}) {
  if (!benchmarkCase || !Array.isArray(benchmarkCase.aspects) || !benchmarkCase.aspects.length) {
    throw new TypeError("benchmarkCase.aspects must contain at least one expected aspect.");
  }

  const coverageById = new Map((Array.isArray(coverage) ? coverage : [])
    .map(item => [String(item.id), item]));
  const sourceById = toSourceMap(verifiedSources);
  const expectedSourceIds = [];
  const foundExpectedSourceIds = [];
  const missingExpectedSourceIds = [];
  const aspectResults = [];

  for (const aspect of benchmarkCase.aspects) {
    const aspectId = String(aspect.id);
    const expectedIds = [...new Set((Array.isArray(aspect.requiredSourceIds)
      ? aspect.requiredSourceIds
      : []).map(String))];
    const ledger = coverageById.get(aspectId);
    const linkedIds = new Set((ledger?.verifiedSourceIds || []).map(String));
    const foundIds = expectedIds.filter(id => {
      const source = sourceById.get(id);
      return linkedIds.has(id) && source?.verified === true;
    });
    const missingIds = expectedIds.filter(id => !foundIds.includes(id));

    expectedSourceIds.push(...expectedIds);
    foundExpectedSourceIds.push(...foundIds);
    missingExpectedSourceIds.push(...missingIds);

    const aspectComplete = expectedIds.length
      ? missingIds.length === 0
      : Boolean(ledger && ledger.status === "verified" && Number(ledger.verifiedSourceCount) > 0);

    aspectResults.push({
      id: aspectId,
      expectedSourceCount: expectedIds.length,
      foundExpectedSourceCount: foundIds.length,
      missingSourceIds: missingIds,
      complete: aspectComplete,
    });
  }

  const expectedAuthors = benchmarkCase.expectedAuthors && typeof benchmarkCase.expectedAuthors === "object"
    ? Object.entries(benchmarkCase.expectedAuthors)
    : [];
  const authorMismatches = expectedAuthors.flatMap(([id, expectedAuthor]) => {
    const source = sourceById.get(String(id));
    return source?.verified === true &&
      normalizeAuthor(source.author) === normalizeAuthor(expectedAuthor)
      ? []
      : [{
          messageId: String(id),
          expectedAuthor: String(expectedAuthor),
          actualAuthor: source?.author == null ? null : String(source.author),
        }];
  });

  const expectedAuthorGroups = Array.isArray(benchmarkCase.expectedAuthorGroups)
    ? benchmarkCase.expectedAuthorGroups
    : [];
  const authorGroupResults = expectedAuthorGroups.map(group => {
    const expectedIds = [...new Set((Array.isArray(group.messageIds) ? group.messageIds : []).map(String))];
    const missingIds = expectedIds.filter(id => sourceById.get(id)?.verified !== true);
    const authors = expectedIds
      .map(id => sourceById.get(id))
      .filter(source => source?.verified === true)
      .map(source => normalizeAuthor(source.author))
      .filter(Boolean);
    const distinctAuthors = new Set(authors);
    return {
      alias: String(group.alias || "participant"),
      expectedMessageCount: expectedIds.length,
      foundMessageCount: expectedIds.length - missingIds.length,
      missingMessageIds: missingIds,
      withinGroupConsistent: expectedIds.length > 0 &&
        authors.length === expectedIds.length &&
        distinctAuthors.size === 1,
      actualAuthorKey: distinctAuthors.size === 1 ? [...distinctAuthors][0] : null,
    };
  });
  const actualAuthorKeys = authorGroupResults.map(group => group.actualAuthorKey).filter(Boolean);
  const duplicateActualAuthors = new Set(actualAuthorKeys.filter((author, index) =>
    actualAuthorKeys.indexOf(author) !== index
  ));
  const authorGroupMismatches = authorGroupResults.flatMap(group => {
    const crossGroupConflict = group.actualAuthorKey && duplicateActualAuthors.has(group.actualAuthorKey);
    return group.withinGroupConsistent && !crossGroupConflict
      ? []
      : [{
          alias: group.alias,
          missingMessageIds: group.missingMessageIds,
          withinGroupConsistent: group.withinGroupConsistent,
          conflictsWithAnotherGroup: Boolean(crossGroupConflict),
        }];
  });
  const validAuthorGroupCount = authorGroupResults.length - authorGroupMismatches.length;
  const authorGroupAccuracyPercent = authorGroupResults.length
    ? Math.round(validAuthorGroupCount / authorGroupResults.length * 1_000) / 10
    : null;

  const expectedQuotes = benchmarkCase.expectedQuotesBySource &&
    typeof benchmarkCase.expectedQuotesBySource === "object"
    ? Object.entries(benchmarkCase.expectedQuotesBySource).flatMap(([id, quotes]) =>
        (Array.isArray(quotes) ? quotes : [quotes]).map(quote => ({
          messageId: String(id),
          quote: String(quote),
        })))
    : [];
  const invalidExpectedQuotes = expectedQuotes.filter(({ messageId, quote }) => {
    const source = sourceById.get(messageId);
    const normalizedQuote = normalizeText(quote);
    return source?.verified !== true ||
      normalizedQuote.length < 4 ||
      !normalizeText(source.text).includes(normalizedQuote);
  });

  const invalidCitationIds = Array.isArray(citationValidation?.invalidIds)
    ? citationValidation.invalidIds.length
    : null;
  const invalidCitationQuotes = Number(citationValidation?.invalidQuoteCount ?? NaN);
  const invalidCitationAuthors = Array.isArray(citationValidation?.invalidAuthors)
    ? citationValidation.invalidAuthors.length
    : null;
  const citationsVerified = citationValidation?.allCitationsVerified === true &&
    invalidCitationIds === 0 &&
    invalidCitationQuotes === 0 &&
    invalidCitationAuthors === 0;

  const checkedClaimCount = Number(claimAudit?.checkedClaimCount ?? 0);
  const unlinkedClaimCount = Number(claimAudit?.unlinkedClaimCount ?? 0);
  const claimsTraceable = claimAudit?.allClaimsTraceable === true &&
    checkedClaimCount >= Number(benchmarkCase.minimumClaimCount ?? 1) &&
    unlinkedClaimCount === 0;

  const expectedAspectCount = benchmarkCase.aspects.length;
  const completeAspectCount = aspectResults.filter(item => item.complete).length;
  const expectedSourceCount = expectedSourceIds.length;
  const foundExpectedSourceCount = foundExpectedSourceIds.length;
  const sourceRecallPercent = expectedSourceCount
    ? Math.round(foundExpectedSourceCount / expectedSourceCount * 1_000) / 10
    : null;
  const aspectCompletenessPercent = Math.round(completeAspectCount / expectedAspectCount * 1_000) / 10;
  const authorAccuracyPercent = expectedAuthors.length
    ? Math.round((expectedAuthors.length - authorMismatches.length) / expectedAuthors.length * 1_000) / 10
    : null;
  const quoteAccuracyPercent = expectedQuotes.length
    ? Math.round((expectedQuotes.length - invalidExpectedQuotes.length) / expectedQuotes.length * 1_000) / 10
    : null;

  const structuralPass =
    completeAspectCount === expectedAspectCount &&
    (!expectedSourceCount || foundExpectedSourceCount === expectedSourceCount) &&
    authorMismatches.length === 0 &&
    authorGroupMismatches.length === 0 &&
    invalidExpectedQuotes.length === 0 &&
    citationsVerified &&
    claimsTraceable;

  const semanticCheckedClaimCount = Number(semanticAudit?.checkedClaimCount ?? 0);
  const semanticUnsupportedClaimCount = Number(semanticAudit?.unsupportedClaimCount ?? NaN);
  const semanticContradictedClaimCount = Number(semanticAudit?.contradictedClaimCount ?? NaN);
  const semanticUncertainClaimCount = Number(semanticAudit?.uncertainClaimCount ?? NaN);
  const semanticEntailmentVerified = semanticAudit?.allClaimsSupported === true &&
    semanticCheckedClaimCount >= Number(benchmarkCase.minimumClaimCount ?? 1) &&
    semanticUnsupportedClaimCount === 0 &&
    semanticContradictedClaimCount === 0 &&
    semanticUncertainClaimCount === 0;

  return {
    benchmarkCaseId: String(benchmarkCase.id || "unnamed"),
    expectedAspectCount,
    completeAspectCount,
    aspectCompletenessPercent,
    expectedSourceCount,
    foundExpectedSourceCount,
    sourceRecallPercent,
    missingExpectedSourceIds,
    authorCheckCount: expectedAuthors.length,
    authorAccuracyPercent,
    authorMismatches,
    expectedAuthorGroupCount: expectedAuthorGroups.length,
    validAuthorGroupCount,
    authorGroupAccuracyPercent,
    authorGroupMismatches,
    quoteCheckCount: expectedQuotes.length,
    quoteAccuracyPercent,
    invalidExpectedQuotes,
    citationsVerified,
    invalidCitationIds,
    invalidCitationQuotes: Number.isFinite(invalidCitationQuotes) ? invalidCitationQuotes : null,
    invalidCitationAuthors,
    checkedClaimCount,
    unlinkedClaimCount,
    claimTraceabilityPercent: claimAudit?.traceabilityPercent ?? null,
    claimsTraceable,
    structuralPass,
    semanticCheckedClaimCount,
    semanticUnsupportedClaimCount: Number.isFinite(semanticUnsupportedClaimCount) ? semanticUnsupportedClaimCount : null,
    semanticContradictedClaimCount: Number.isFinite(semanticContradictedClaimCount) ? semanticContradictedClaimCount : null,
    semanticUncertainClaimCount: Number.isFinite(semanticUncertainClaimCount) ? semanticUncertainClaimCount : null,
    semanticEntailmentVerified,
    fullAccuracyPass: structuralPass && semanticEntailmentVerified,
    aspectResults,
  };
}
