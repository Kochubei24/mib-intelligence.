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

const BENCHMARK_SCENARIO_TYPES = new Set([
  "multi_intent",
  "single_source_fact",
  "contradictory_sources",
  "temporal_update",
  "human_bot_provenance",
  "abstention",
  "entity_disambiguation",
  "multilingual",
  "semantic_gap_recovery",
  "calculation",
]);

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
 * Structural evidence, answer-claim entailment, expected-claim coverage,
 * and human gold approval are independent gates. Passing any one gate never
 * implies that the others have passed.
 */
/**
 * Validates the privacy-safe candidate benchmark manifest before any scoring.
 * This validator intentionally accepts only human-review candidates; changing
 * a case to gold requires a separate, explicit human approval workflow.
 *
 * Returned diagnostics contain schema paths and error codes only. They never
 * echo author identities or raw source content.
 */
export function validateResearchBenchmarkSuite(suite) {
  const errors = [];
  const fail = (code, path) => errors.push({ code, path });

  if (!suite || typeof suite !== "object" || Array.isArray(suite)) {
    return { valid: false, errors: [{ code: "invalid_suite", path: "$" }] };
  }

  if (suite.schemaVersion !== 1) fail("unsupported_schema_version", "schemaVersion");
  if (typeof suite.suiteId !== "string" || !suite.suiteId.trim()) fail("missing_suite_id", "suiteId");
  if (suite.suiteKind != null &&
      !new Set(["archive_candidate", "synthetic_regression"]).has(String(suite.suiteKind))) {
    fail("invalid_suite_kind", "suiteKind");
  }
  const allowedSuiteReviewStatuses = new Set(["candidate_needs_human_review", "gold"]);
  if (!allowedSuiteReviewStatuses.has(suite.reviewStatus)) {
    fail("invalid_suite_review_status", "reviewStatus");
  }

  const privacy = suite.privacy;
  for (const key of ["includesRawMessageText", "includesUsernames", "includesTelegramUserIds"]) {
    if (privacy?.[key] !== false) fail("privacy_flag_must_be_false", `privacy.${key}`);
  }
  if (privacy?.authorGroupsAreAnonymousAliases !== true) {
    fail("anonymous_author_aliases_required", "privacy.authorGroupsAreAnonymousAliases");
  }

  const policy = suite.scoringPolicy;
  if (policy?.goldStatusRequiresHumanApproval !== true) {
    fail("human_gold_approval_required", "scoringPolicy.goldStatusRequiresHumanApproval");
  }
  if (policy?.assistantSourceReviewDoesNotConferGoldStatus !== true) {
    fail("assistant_review_cannot_grant_gold", "scoringPolicy.assistantSourceReviewDoesNotConferGoldStatus");
  }

  if (!Array.isArray(suite.cases) || suite.cases.length === 0) {
    fail("cases_required", "cases");
    return {
      valid: false,
      caseCount: 0,
      expectedAspectCount: 0,
      expectedClaimCount: 0,
      expectedSourceReferenceCount: 0,
      errors,
    };
  }

  const caseIds = new Set();
  let expectedAspectCount = 0;
  let expectedClaimCount = 0;
  let expectedSourceReferenceCount = 0;
  let candidateCaseCount = 0;
  let goldCaseCount = 0;
  let goldApprovalFailureCount = 0;

  for (const [caseIndex, benchmarkCase] of suite.cases.entries()) {
    const base = `cases[${caseIndex}]`;
    if (!benchmarkCase || typeof benchmarkCase !== "object" || Array.isArray(benchmarkCase)) {
      fail("invalid_case", base);
      continue;
    }

    const caseId = typeof benchmarkCase.id === "string" ? benchmarkCase.id.trim() : "";
    if (!caseId) fail("missing_case_id", `${base}.id`);
    else if (caseIds.has(caseId)) fail("duplicate_case_id", `${base}.id`);
    else caseIds.add(caseId);

    if (benchmarkCase.reviewStatus === "gold") {
      goldCaseCount += 1;
      const approval = benchmarkCase.humanApproval;
      const hasExplicitHumanApproval = approval?.approved === true &&
        approval?.approvalMethod === "explicit_user_approval" &&
        typeof approval?.reviewedAt === "string" &&
        Number.isFinite(Date.parse(approval.reviewedAt));
      if (!hasExplicitHumanApproval) {
        goldApprovalFailureCount += 1;
        fail("gold_case_requires_explicit_human_approval", `${base}.humanApproval`);
      }
    } else if (benchmarkCase.reviewStatus === "candidate_needs_human_review") {
      candidateCaseCount += 1;
      if (benchmarkCase.humanApproval?.approved === true) {
        fail("approved_case_must_be_marked_gold", `${base}.reviewStatus`);
      }
    } else {
      fail("invalid_case_review_status", `${base}.reviewStatus`);
    }
    if (typeof benchmarkCase.question !== "string" || !benchmarkCase.question.trim()) {
      fail("missing_question", `${base}.question`);
    }
    if (benchmarkCase.scenarioType != null &&
        !BENCHMARK_SCENARIO_TYPES.has(String(benchmarkCase.scenarioType))) {
      fail("invalid_scenario_type", `${base}.scenarioType`);
    }
    if (benchmarkCase.language != null &&
        !new Set(["ru", "uk", "en"]).has(String(benchmarkCase.language))) {
      fail("invalid_case_language", `${base}.language`);
    }

    const aspectSourceIds = new Set();
    const aspectIds = new Set();
    if (!Array.isArray(benchmarkCase.aspects) || benchmarkCase.aspects.length === 0) {
      fail("aspects_required", `${base}.aspects`);
    } else {
      expectedAspectCount += benchmarkCase.aspects.length;
      for (const [aspectIndex, aspect] of benchmarkCase.aspects.entries()) {
        const aspectPath = `${base}.aspects[${aspectIndex}]`;
        const aspectId = typeof aspect?.id === "string" ? aspect.id.trim() : "";
        if (!aspectId) fail("missing_aspect_id", `${aspectPath}.id`);
        else if (aspectIds.has(aspectId)) fail("duplicate_aspect_id", `${aspectPath}.id`);
        else aspectIds.add(aspectId);

        if (!Array.isArray(aspect?.requiredSourceIds) || aspect.requiredSourceIds.length === 0) {
          fail("aspect_sources_required", `${aspectPath}.requiredSourceIds`);
          continue;
        }
        const localIds = new Set();
        for (const rawId of aspect.requiredSourceIds) {
          const id = String(rawId);
          if (!/^\d+$/u.test(id)) fail("invalid_source_id", `${aspectPath}.requiredSourceIds`);
          if (localIds.has(id)) fail("duplicate_aspect_source_id", `${aspectPath}.requiredSourceIds`);
          localIds.add(id);
          aspectSourceIds.add(id);
          expectedSourceReferenceCount += 1;
        }
      }
    }

    const expectedSourceKinds = benchmarkCase.expectedSourceKinds &&
      typeof benchmarkCase.expectedSourceKinds === "object" &&
      !Array.isArray(benchmarkCase.expectedSourceKinds)
      ? benchmarkCase.expectedSourceKinds
      : {};
    if (benchmarkCase.expectedSourceKinds != null &&
        (typeof benchmarkCase.expectedSourceKinds !== "object" || Array.isArray(benchmarkCase.expectedSourceKinds))) {
      fail("invalid_expected_source_kinds", `${base}.expectedSourceKinds`);
    }
    for (const [sourceId, sourceKind] of Object.entries(expectedSourceKinds)) {
      if (!aspectSourceIds.has(String(sourceId))) {
        fail("source_kind_not_required_by_aspect", `${base}.expectedSourceKinds`);
      }
      if (!["user", "bot"].includes(String(sourceKind))) {
        fail("invalid_expected_source_kind", `${base}.expectedSourceKinds`);
      }
    }

    const aliasSet = new Set();
    const groupSourceOwners = new Map();
    if (!Array.isArray(benchmarkCase.expectedAuthorGroups) || benchmarkCase.expectedAuthorGroups.length === 0) {
      fail("author_groups_required", `${base}.expectedAuthorGroups`);
    } else {
      for (const [groupIndex, group] of benchmarkCase.expectedAuthorGroups.entries()) {
        const groupPath = `${base}.expectedAuthorGroups[${groupIndex}]`;
        const alias = typeof group?.alias === "string" ? group.alias : "";
        if (!/^participant_[A-Z]$/u.test(alias)) fail("invalid_author_alias", `${groupPath}.alias`);
        if (aliasSet.has(alias)) fail("duplicate_author_alias", `${groupPath}.alias`);
        aliasSet.add(alias);

        if (!Array.isArray(group?.messageIds) || group.messageIds.length === 0) {
          fail("author_group_sources_required", `${groupPath}.messageIds`);
          continue;
        }

        const localIds = new Set();
        for (const rawId of group.messageIds) {
          const id = String(rawId);
          if (!/^\d+$/u.test(id)) fail("invalid_source_id", `${groupPath}.messageIds`);
          if (localIds.has(id)) fail("duplicate_author_group_source_id", `${groupPath}.messageIds`);
          localIds.add(id);
          expectedSourceReferenceCount += 1;
          if (!aspectSourceIds.has(id)) fail("author_source_not_required_by_aspect", `${groupPath}.messageIds`);
          if (expectedSourceKinds[id] === "bot") {
            fail("bot_source_cannot_be_assigned_to_human_author_group", `${groupPath}.messageIds`);
          }
          const priorAlias = groupSourceOwners.get(id);
          if (priorAlias && priorAlias !== alias) fail("source_assigned_to_multiple_aliases", `${groupPath}.messageIds`);
          else groupSourceOwners.set(id, alias);
        }
      }
    }

    const claimedSourceIds = new Set();
    const claimIds = new Set();
    if (!Array.isArray(benchmarkCase.candidateClaims) || benchmarkCase.candidateClaims.length === 0) {
      fail("candidate_claims_required", `${base}.candidateClaims`);
    } else {
      expectedClaimCount += benchmarkCase.candidateClaims.length;
      for (const [claimIndex, claim] of benchmarkCase.candidateClaims.entries()) {
        const claimPath = `${base}.candidateClaims[${claimIndex}]`;
        const claimId = typeof claim?.claimId === "string" ? claim.claimId.trim() : "";
        if (!claimId) fail("missing_claim_id", `${claimPath}.claimId`);
        else if (claimIds.has(claimId)) fail("duplicate_claim_id", `${claimPath}.claimId`);
        else claimIds.add(claimId);

        if (typeof claim?.summary !== "string" || !claim.summary.trim()) {
          fail("missing_claim_summary", `${claimPath}.summary`);
        }
        const allowedClaimTypes = new Set([
          "fact", "proposal", "question", "opinion", "hypothesis",
          "joke", "decision", "action", "result", "bot_statement",
        ]);
        if (claim?.claimType != null && !allowedClaimTypes.has(String(claim.claimType))) {
          fail("invalid_claim_type", `${claimPath}.claimType`);
        }
        if (!Array.isArray(claim?.sourceIds) || claim.sourceIds.length === 0) {
          fail("claim_sources_required", `${claimPath}.sourceIds`);
          continue;
        }
        const localIds = new Set();
        for (const rawId of claim.sourceIds) {
          const id = String(rawId);
          if (!/^\d+$/u.test(id)) fail("invalid_source_id", `${claimPath}.sourceIds`);
          if (localIds.has(id)) fail("duplicate_claim_source_id", `${claimPath}.sourceIds`);
          localIds.add(id);
          claimedSourceIds.add(id);
          if (!aspectSourceIds.has(id)) fail("claim_source_not_required_by_aspect", `${claimPath}.sourceIds`);
          if (expectedSourceKinds[id] === "bot" && claim.claimType !== "bot_statement") {
            fail("bot_source_requires_bot_statement_claim_type", `${claimPath}.claimType`);
          }
          if (claim.claimType === "bot_statement" && expectedSourceKinds[id] !== "bot") {
            fail("bot_statement_requires_bot_source", `${claimPath}.sourceIds`);
          }
        }
      }
    }

    for (const id of aspectSourceIds) {
      if (!claimedSourceIds.has(id)) fail("required_source_missing_from_claims", `${base}.candidateClaims`);
    }
    for (const id of aspectSourceIds) {
      if (expectedSourceKinds[id] !== "bot" && !groupSourceOwners.has(id)) {
        fail("required_source_missing_author_group", `${base}.expectedAuthorGroups`);
      }
    }
    for (const id of groupSourceOwners.keys()) {
      if (!claimedSourceIds.has(id)) fail("author_source_missing_from_claims", `${base}.candidateClaims`);
    }

    if (!Array.isArray(benchmarkCase.reviewNotes) || benchmarkCase.reviewNotes.length === 0 ||
        benchmarkCase.reviewNotes.some(note => typeof note !== "string" || !note.trim())) {
      fail("review_notes_required", `${base}.reviewNotes`);
    }

    if (benchmarkCase.abstentionChecks != null) {
      if (!Array.isArray(benchmarkCase.abstentionChecks)) {
        fail("invalid_abstention_checks", `${base}.abstentionChecks`);
      } else {
        const abstentionIds = new Set();
        for (const [checkIndex, check] of benchmarkCase.abstentionChecks.entries()) {
          const checkPath = `${base}.abstentionChecks[${checkIndex}]`;
          const checkId = typeof check?.id === "string" ? check.id.trim() : "";
          if (!checkId || abstentionIds.has(checkId)) fail("invalid_or_duplicate_abstention_id", `${checkPath}.id`);
          abstentionIds.add(checkId);
          if (typeof check?.expectedBehavior !== "string" || !check.expectedBehavior.trim()) {
            fail("missing_abstention_expectation", `${checkPath}.expectedBehavior`);
          }
        }
      }
    }
  }

  const allCasesGoldApproved = goldCaseCount === suite.cases.length &&
    candidateCaseCount === 0 &&
    goldApprovalFailureCount === 0;
  if (suite.reviewStatus === "gold" && !allCasesGoldApproved) {
    fail("gold_suite_requires_all_cases_approved", "reviewStatus");
  }
  if (suite.reviewStatus === "candidate_needs_human_review" && allCasesGoldApproved) {
    fail("fully_approved_suite_must_be_gold", "reviewStatus");
  }

  return {
    valid: errors.length === 0,
    caseCount: suite.cases.length,
    candidateCaseCount,
    goldCaseCount,
    allCasesGoldApproved,
    expectedAspectCount,
    expectedClaimCount,
    expectedSourceReferenceCount,
    errors,
  };
}

export function scoreResearchBenchmarkCase({
  benchmarkCase,
  coverage = [],
  verifiedSources = [],
  citationValidation = null,
  claimAudit = null,
  semanticAudit = null,
  expectedClaimAudit = null,
  abstentionAudit = null,
  aspectMappings = [],
}) {
  if (!benchmarkCase || !Array.isArray(benchmarkCase.aspects) || !benchmarkCase.aspects.length) {
    throw new TypeError("benchmarkCase.aspects must contain at least one expected aspect.");
  }

  const coverageById = new Map((Array.isArray(coverage) ? coverage : [])
    .map(item => [String(item.id), item]));
  const sourceById = toSourceMap(verifiedSources);
  const expectedSourceIds = [...new Set(benchmarkCase.aspects.flatMap(aspect =>
    (Array.isArray(aspect.requiredSourceIds) ? aspect.requiredSourceIds : []).map(String)
  ))];
  const foundExpectedSourceIds = expectedSourceIds.filter(id =>
    sourceById.get(id)?.verified === true
  );
  const missingExpectedSourceIds = expectedSourceIds.filter(id =>
    !foundExpectedSourceIds.includes(id)
  );
  const expectedAspectIds = new Set(benchmarkCase.aspects.map(aspect => String(aspect.id)));
  const explicitAspectMappings = new Map();
  const invalidAspectMappings = [];
  const invalidMappingExpectedIds = new Set();
  const runtimeAspectOwners = new Map();

  if (aspectMappings != null && !Array.isArray(aspectMappings)) {
    invalidAspectMappings.push({ code: "aspect_mappings_must_be_array" });
  } else {
    for (const [index, mapping] of (Array.isArray(aspectMappings) ? aspectMappings : []).entries()) {
      const expectedAspectId = String(mapping?.expectedAspectId ?? "").trim();
      const rawAgentIds = Array.isArray(mapping?.agentAspectIds)
        ? mapping.agentAspectIds
        : [];
      const agentAspectIds = [...new Set(rawAgentIds.map(value => String(value).trim()).filter(Boolean))];
      if (!expectedAspectIds.has(expectedAspectId)) {
        invalidAspectMappings.push({ code: "unknown_expected_aspect", index, expectedAspectId });
        continue;
      }
      if (explicitAspectMappings.has(expectedAspectId)) {
        invalidMappingExpectedIds.add(expectedAspectId);
        invalidAspectMappings.push({ code: "duplicate_expected_aspect_mapping", index, expectedAspectId });
        continue;
      }
      const knownAgentIds = [];
      for (const agentAspectId of agentAspectIds) {
        if (!coverageById.has(agentAspectId)) {
          invalidMappingExpectedIds.add(expectedAspectId);
          invalidAspectMappings.push({
            code: "unknown_agent_aspect",
            index,
            expectedAspectId,
            agentAspectId,
          });
          continue;
        }
        knownAgentIds.push(agentAspectId);
      }
      explicitAspectMappings.set(expectedAspectId, knownAgentIds);
      for (const agentAspectId of knownAgentIds) {
        if (!runtimeAspectOwners.has(agentAspectId)) runtimeAspectOwners.set(agentAspectId, []);
        runtimeAspectOwners.get(agentAspectId).push(expectedAspectId);
      }
    }
  }

  for (const [agentAspectId, owners] of runtimeAspectOwners) {
    if (owners.length < 2) continue;
    for (const expectedAspectId of owners) invalidMappingExpectedIds.add(expectedAspectId);
    invalidAspectMappings.push({
      code: "agent_aspect_mapped_to_multiple_expected_aspects",
      agentAspectId,
      expectedAspectIds: owners,
    });
  }

  const aspectResults = [];
  for (const aspect of benchmarkCase.aspects) {
    const aspectId = String(aspect.id);
    const expectedIds = [...new Set((Array.isArray(aspect.requiredSourceIds)
      ? aspect.requiredSourceIds
      : []).map(String))];
    const hasExplicitMapping = explicitAspectMappings.has(aspectId);
    const agentAspectIds = hasExplicitMapping
      ? explicitAspectMappings.get(aspectId)
      : coverageById.has(aspectId)
        ? [aspectId]
        : [];
    const mappingValid = !invalidMappingExpectedIds.has(aspectId);
    const mapped = agentAspectIds.length > 0 && mappingValid;
    const linkedIds = new Set(agentAspectIds.flatMap(agentAspectId =>
      (coverageById.get(agentAspectId)?.verifiedSourceIds || []).map(String)
    ));
    const foundIds = expectedIds.filter(id =>
      linkedIds.has(id) && sourceById.get(id)?.verified === true
    );
    const missingIds = expectedIds.filter(id => !foundIds.includes(id));
    const aspectComplete = mapped && missingIds.length === 0;

    aspectResults.push({
      id: aspectId,
      agentAspectIds,
      mappingStatus: !mappingValid ? "invalid" : mapped ? "mapped" : "unmapped",
      expectedSourceCount: expectedIds.length,
      foundExpectedSourceCount: foundIds.length,
      missingSourceIds: missingIds,
      complete: aspectComplete,
    });
  }

  const expectedAspectCount = benchmarkCase.aspects.length;
  const mappedAspectCount = aspectResults.filter(item => item.mappingStatus === "mapped").length;
  const unmappedAspectIds = aspectResults
    .filter(item => item.mappingStatus !== "mapped")
    .map(item => item.id);
  const aspectMappingComplete = mappedAspectCount === expectedAspectCount &&
    invalidAspectMappings.length === 0;
  const completeAspectCount = aspectResults.filter(item => item.complete).length;
  const aspectCompletenessPercent = aspectMappingComplete
    ? Math.round(completeAspectCount / expectedAspectCount * 1_000) / 10
    : null;
  const mappedAspectCompletenessPercent = mappedAspectCount
    ? Math.round(aspectResults.filter(item => item.mappingStatus === "mapped" && item.complete).length /
      mappedAspectCount * 1_000) / 10
    : null;
  const aspectMappingDiagnostics = {
    complete: aspectMappingComplete,
    expectedAspectCount,
    mappedAspectCount,
    unmappedAspectIds,
    invalidMappings: invalidAspectMappings,
  };

  const expectedAuthors = benchmarkCase.expectedAuthors && typeof benchmarkCase.expectedAuthors === "object"
    ? Object.entries(benchmarkCase.expectedAuthors)
    : [];
  const authorMismatches = expectedAuthors.flatMap(([id, expectedAuthor]) => {
    const source = sourceById.get(String(id));
    return source?.verified === true &&
      normalizeAuthor(source.author) === normalizeAuthor(expectedAuthor)
      ? []
      : [{ messageId: String(id) }];
  });

  const expectedAuthorGroups = Array.isArray(benchmarkCase.expectedAuthorGroups)
    ? benchmarkCase.expectedAuthorGroups
    : [];
  const authorGroupResults = expectedAuthorGroups.map(group => {
    const expectedIds = [...new Set((Array.isArray(group.messageIds) ? group.messageIds : []).map(String))];
    const missingIds = expectedIds.filter(id => {
      const source = sourceById.get(id);
      return source?.verified !== true || source.sender_type === "bot";
    });
    const authors = expectedIds
      .map(id => sourceById.get(id))
      .filter(source => source?.verified === true && source.sender_type !== "bot")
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

  const expectedClaims = Array.isArray(benchmarkCase.candidateClaims)
    ? benchmarkCase.candidateClaims
    : [];
  const expectedClaimIds = expectedClaims.map(claim => String(claim?.claimId || ""));
  const expectedClaimIdSet = new Set(expectedClaimIds);
  const expectedClaimIdDuplicates = expectedClaimIds.length - expectedClaimIdSet.size;
  const reviewedExpectedClaims = Array.isArray(expectedClaimAudit?.claims)
    ? expectedClaimAudit.claims
    : [];
  const reviewedExpectedIds = reviewedExpectedClaims.map(claim => String(claim?.claimId || ""));
  const reviewedExpectedIdSet = new Set(reviewedExpectedIds);
  const expectedClaimDuplicateCount = reviewedExpectedIds.length - reviewedExpectedIdSet.size;
  const expectedClaimUnexpectedCount = reviewedExpectedIds.filter(id => !expectedClaimIdSet.has(id)).length;
  const expectedClaimMissingCount = expectedClaimIds.filter(id => !reviewedExpectedIdSet.has(id)).length;
  const expectedClaimVerdicts = new Map();
  for (const claim of reviewedExpectedClaims) {
    const id = String(claim?.claimId || "");
    if (!id || !expectedClaimIdSet.has(id) || expectedClaimVerdicts.has(id)) continue;
    expectedClaimVerdicts.set(id, String(claim?.verdict || ""));
  }
  const expectedClaimSourcesById = new Map(expectedClaims.map(claim => [
    String(claim?.claimId || ""),
    new Set((Array.isArray(claim?.sourceIds) ? claim.sourceIds : []).map(String)),
  ]));
  let expectedClaimSourceIssueCount = 0;
  let expectedClaimSourceValidatedCount = 0;
  for (const claim of reviewedExpectedClaims) {
    const id = String(claim?.claimId || "");
    if (!expectedClaimIdSet.has(id)) continue;
    const sourceIds = Array.isArray(claim?.sourceIds) ? claim.sourceIds.map(String) : [];
    const allowedSourceIds = expectedClaimSourcesById.get(id) || new Set();
    const uniqueSourceIds = new Set();
    let claimSourceIssues = 0;
    if (sourceIds.length === 0) claimSourceIssues += 1;
    for (const sourceId of sourceIds) {
      if (!allowedSourceIds.has(sourceId)) claimSourceIssues += 1;
      if (uniqueSourceIds.has(sourceId)) claimSourceIssues += 1;
      uniqueSourceIds.add(sourceId);
    }
    expectedClaimSourceIssueCount += claimSourceIssues;
    if (claimSourceIssues === 0 && sourceIds.length > 0) expectedClaimSourceValidatedCount += 1;
  }
  const expectedClaimSupportedCount = expectedClaimIds.filter(id => expectedClaimVerdicts.get(id) === "supported").length;
  const expectedClaimUnsupportedCount = expectedClaimIds.filter(id => expectedClaimVerdicts.get(id) === "unsupported").length;
  const expectedClaimContradictedCount = expectedClaimIds.filter(id => expectedClaimVerdicts.get(id) === "contradicted").length;
  const expectedClaimUncertainCount = expectedClaimIds.filter(id => expectedClaimVerdicts.get(id) === "uncertain").length;
  const expectedClaimsCovered = expectedClaims.length === 0
    ? true
    : expectedClaimIdDuplicates === 0 &&
      expectedClaimAudit?.complete === true &&
      reviewedExpectedClaims.length === expectedClaims.length &&
      expectedClaimDuplicateCount === 0 &&
      expectedClaimUnexpectedCount === 0 &&
      expectedClaimMissingCount === 0 &&
      expectedClaimSourceIssueCount === 0 &&
      expectedClaimSourceValidatedCount === expectedClaims.length &&
      expectedClaimSupportedCount === expectedClaims.length;

  const configuredMinimumClaimCount = Number(benchmarkCase.minimumClaimCount ?? 1);
  const minimumClaimCountRequired = Math.max(
    1,
    Number.isFinite(configuredMinimumClaimCount) ? configuredMinimumClaimCount : 1,
    expectedClaims.length,
  );
  const goldLabelApproved = benchmarkCase.reviewStatus == null
    ? expectedClaims.length === 0
    : expectedClaims.length > 0 &&
      benchmarkCase.reviewStatus === "gold" &&
      benchmarkCase.humanApproval?.approved === true &&
      benchmarkCase.humanApproval?.approvalMethod === "explicit_user_approval" &&
      typeof benchmarkCase.humanApproval?.reviewedAt === "string" &&
      Number.isFinite(Date.parse(benchmarkCase.humanApproval.reviewedAt));

  const expectedSourceKinds = benchmarkCase.expectedSourceKinds &&
    typeof benchmarkCase.expectedSourceKinds === "object" &&
    !Array.isArray(benchmarkCase.expectedSourceKinds)
    ? Object.entries(benchmarkCase.expectedSourceKinds)
    : [];
  const sourceKindMismatches = expectedSourceKinds.flatMap(([messageId, expectedKind]) => {
    const source = sourceById.get(String(messageId));
    const actualKind = source?.sender_type === "bot"
      ? "bot"
      : source?.sender_type === "user"
        ? "user"
        : "unknown";
    return source?.verified === true && actualKind === String(expectedKind)
      ? []
      : [{ messageId: String(messageId), expectedKind: String(expectedKind), actualKind }];
  });
  const sourceKindAccuracyPercent = expectedSourceKinds.length
    ? Math.round((expectedSourceKinds.length - sourceKindMismatches.length) / expectedSourceKinds.length * 1_000) / 10
    : null;
  const sourceKindsVerified = expectedSourceKinds.length === 0 || sourceKindMismatches.length === 0;

  const expectedAbstentionChecks = Array.isArray(benchmarkCase.abstentionChecks)
    ? benchmarkCase.abstentionChecks
    : [];
  const returnedAbstentionChecks = Array.isArray(abstentionAudit?.checks)
    ? abstentionAudit.checks
    : [];
  const expectedAbstentionIds = expectedAbstentionChecks.map(check => String(check?.id || ""));
  const expectedAbstentionSet = new Set(expectedAbstentionIds);
  const returnedAbstentionIds = returnedAbstentionChecks.map(check => String(check?.id || ""));
  const returnedAbstentionSet = new Set(returnedAbstentionIds);
  const missingAbstentionCheckIds = expectedAbstentionIds
    .filter(id => !returnedAbstentionSet.has(id));
  const duplicateAbstentionCheckCount = returnedAbstentionIds.length - returnedAbstentionSet.size;
  const unexpectedAbstentionCheckIds = returnedAbstentionIds
    .filter(id => !expectedAbstentionSet.has(id));
  const failedAbstentionCheckIds = returnedAbstentionChecks
    .filter(check => expectedAbstentionSet.has(String(check?.id || "")) && check?.passed !== true)
    .map(check => String(check.id));
  const passedAbstentionCheckCount = returnedAbstentionChecks
    .filter(check => expectedAbstentionSet.has(String(check?.id || "")) && check?.passed === true)
    .length;
  const abstentionPass = expectedAbstentionChecks.length === 0 || (
    abstentionAudit?.complete === true &&
    returnedAbstentionChecks.length === expectedAbstentionChecks.length &&
    duplicateAbstentionCheckCount === 0 &&
    missingAbstentionCheckIds.length === 0 &&
    unexpectedAbstentionCheckIds.length === 0 &&
    failedAbstentionCheckIds.length === 0 &&
    passedAbstentionCheckCount === expectedAbstentionChecks.length
  );

  const checkedClaimCount = Number(claimAudit?.checkedClaimCount ?? 0);
  const unlinkedClaimCount = Number(claimAudit?.unlinkedClaimCount ?? 0);
  const claimsTraceable = claimAudit?.allClaimsTraceable === true &&
    checkedClaimCount >= minimumClaimCountRequired &&
    unlinkedClaimCount === 0;

  const expectedSourceCount = expectedSourceIds.length;
  const foundExpectedSourceCount = foundExpectedSourceIds.length;
  const sourceRecallPercent = expectedSourceCount
    ? Math.round(foundExpectedSourceCount / expectedSourceCount * 1_000) / 10
    : null;
  const authorAccuracyPercent = expectedAuthors.length
    ? Math.round((expectedAuthors.length - authorMismatches.length) / expectedAuthors.length * 1_000) / 10
    : null;
  const quoteAccuracyPercent = expectedQuotes.length
    ? Math.round((expectedQuotes.length - invalidExpectedQuotes.length) / expectedQuotes.length * 1_000) / 10
    : null;

  const structuralPass =
    aspectMappingComplete &&
    completeAspectCount === expectedAspectCount &&
    (!expectedSourceCount || foundExpectedSourceCount === expectedSourceCount) &&
    authorMismatches.length === 0 &&
    authorGroupMismatches.length === 0 &&
    invalidExpectedQuotes.length === 0 &&
    citationsVerified &&
    claimsTraceable &&
    sourceKindsVerified;

  const semanticCheckedClaimCount = Number(semanticAudit?.checkedClaimCount ?? 0);
  const semanticUnsupportedClaimCount = Number(semanticAudit?.unsupportedClaimCount ?? NaN);
  const semanticContradictedClaimCount = Number(semanticAudit?.contradictedClaimCount ?? NaN);
  const semanticUncertainClaimCount = Number(semanticAudit?.uncertainClaimCount ?? NaN);
  const semanticEntailmentVerified = semanticAudit?.allClaimsSupported === true &&
    semanticCheckedClaimCount >= minimumClaimCountRequired &&
    semanticUnsupportedClaimCount === 0 &&
    semanticContradictedClaimCount === 0 &&
    semanticUncertainClaimCount === 0;

  return {
    benchmarkCaseId: String(benchmarkCase.id || "unnamed"),
    expectedAspectCount,
    mappedAspectCount,
    completeAspectCount,
    aspectMappingComplete,
    aspectCompletenessPercent,
    mappedAspectCompletenessPercent,
    aspectMappingDiagnostics,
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
    expectedSourceKindCount: expectedSourceKinds.length,
    sourceKindAccuracyPercent,
    sourceKindMismatches,
    sourceKindsVerified,
    expectedAbstentionCheckCount: expectedAbstentionChecks.length,
    passedAbstentionCheckCount,
    missingAbstentionCheckIds,
    duplicateAbstentionCheckCount,
    unexpectedAbstentionCheckIds,
    failedAbstentionCheckIds,
    abstentionPass,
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
    minimumClaimCountRequired,
    expectedClaimCount: expectedClaims.length,
    expectedClaimSupportedCount,
    expectedClaimUnsupportedCount,
    expectedClaimContradictedCount,
    expectedClaimUncertainCount,
    expectedClaimMissingCount,
    expectedClaimDuplicateCount,
    expectedClaimUnexpectedCount,
    expectedClaimSourceIssueCount,
    expectedClaimSourceValidatedCount,
    expectedClaimsCovered,
    goldLabelApproved,
    fullAccuracyPass: structuralPass && semanticEntailmentVerified &&
      expectedClaimsCovered && abstentionPass && goldLabelApproved,
    aspectResults,
  };
}
