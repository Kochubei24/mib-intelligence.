import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  scoreResearchBenchmarkCase,
  validateResearchBenchmarkSuite,
} from "../src/research-benchmark.js";

const benchmarkCase = {
  id: "synthetic-two-aspect-regression",
  minimumClaimCount: 1,
  aspects: [
    { id: "tasks", requiredSourceIds: ["101"] },
    { id: "costs", requiredSourceIds: ["102", "103"] },
  ],
  expectedAuthors: {
    "101": "@alice",
    "102": "@bob",
    "103": "@carol",
  },
  expectedQuotesBySource: {
    "101": ["создать игровой помощник"],
    "102": ["стоимость API"],
    "103": ["оплату токенов"],
  },
};

const perfectRun = {
  coverage: [
    { id: "tasks", status: "verified", verifiedSourceIds: ["101"], verifiedSourceCount: 1 },
    { id: "costs", status: "verified", verifiedSourceIds: ["102", "103"], verifiedSourceCount: 2 },
  ],
  verifiedSources: [
    { message_id: "101", author: "@alice", text: "Предложили создать игровой помощник.", verified: true },
    { message_id: "102", author: "@bob", text: "Обсуждали стоимость API.", verified: true },
    { message_id: "103", author: "@carol", text: "Обсуждали оплату токенов.", verified: true },
  ],
  citationValidation: {
    allCitationsVerified: true,
    invalidIds: [],
    invalidQuoteCount: 0,
    invalidAuthors: [],
  },
  claimAudit: {
    checkedClaimCount: 3,
    linkedClaimCount: 3,
    unlinkedClaimCount: 0,
    traceabilityPercent: 100,
    allClaimsTraceable: true,
    semanticSupportVerified: false,
  },
};

test("benchmark scorer reports source, aspect, author, quote and traceability metrics independently", () => {
  const result = scoreResearchBenchmarkCase({
    benchmarkCase,
    ...perfectRun,
  });

  assert.equal(result.benchmarkCaseId, "synthetic-two-aspect-regression");
  assert.equal(result.aspectCompletenessPercent, 100);
  assert.equal(result.sourceRecallPercent, 100);
  assert.equal(result.authorAccuracyPercent, 100);
  assert.equal(result.quoteAccuracyPercent, 100);
  assert.equal(result.claimTraceabilityPercent, 100);
  assert.equal(result.structuralPass, true);
  assert.equal(result.semanticEntailmentVerified, false);
  assert.equal(result.fullAccuracyPass, false);
});

test("benchmark scoring separates global source recall from explicitly mapped aspect coverage", () => {
  const mappedCase = {
    id: "dynamic-aspect-mapping-regression",
    aspects: [
      { id: "scope", requiredSourceIds: ["101"] },
      { id: "invocation", requiredSourceIds: ["102"] },
    ],
  };
  const mappedSources = [
    { message_id: "101", author: "@alice", text: "Помощник по игре.", verified: true },
    { message_id: "102", author: "@bob", text: "Обращаться как Советник.", verified: true },
  ];
  const dynamicCoverage = [
    { id: "aspect_1", status: "verified", verifiedSourceIds: ["101"], verifiedSourceCount: 1 },
    { id: "aspect_2", status: "verified", verifiedSourceIds: ["102"], verifiedSourceCount: 1 },
  ];
  const unmapped = scoreResearchBenchmarkCase({
    ...perfectRun,
    benchmarkCase: mappedCase,
    coverage: dynamicCoverage,
    verifiedSources: mappedSources,
  });

  assert.equal(unmapped.sourceRecallPercent, 100);
  assert.equal(unmapped.expectedSourceCount, 2);
  assert.equal(unmapped.foundExpectedSourceCount, 2);
  assert.equal(unmapped.aspectCompletenessPercent, null);
  assert.equal(unmapped.mappedAspectCompletenessPercent, null);
  assert.deepEqual(unmapped.aspectMappingDiagnostics.unmappedAspectIds, ["scope", "invocation"]);
  assert.equal(unmapped.structuralPass, false);

  const reviewed = scoreResearchBenchmarkCase({
    ...perfectRun,
    benchmarkCase: mappedCase,
    coverage: dynamicCoverage,
    verifiedSources: mappedSources,
    aspectMappings: [
      { expectedAspectId: "scope", agentAspectIds: ["aspect_1"] },
      { expectedAspectId: "invocation", agentAspectIds: ["aspect_2"] },
    ],
  });
  assert.equal(reviewed.sourceRecallPercent, 100);
  assert.equal(reviewed.aspectCompletenessPercent, 100);
  assert.equal(reviewed.mappedAspectCompletenessPercent, 100);
  assert.equal(reviewed.aspectMappingComplete, true);
  assert.equal(reviewed.structuralPass, true);
});

test("benchmark scoring rejects ambiguous one-to-many runtime aspect mappings", () => {
  const result = scoreResearchBenchmarkCase({
    benchmarkCase: {
      id: "ambiguous-aspect-mapping-regression",
      aspects: [
        { id: "scope", requiredSourceIds: ["101"] },
        { id: "commands", requiredSourceIds: ["101"] },
      ],
    },
    coverage: [
      { id: "aspect_1", status: "verified", verifiedSourceIds: ["101"], verifiedSourceCount: 1 },
    ],
    verifiedSources: [
      { message_id: "101", author: "@alice", text: "Общее описание помощника.", verified: true },
    ],
    aspectMappings: [
      { expectedAspectId: "scope", agentAspectIds: ["aspect_1"] },
      { expectedAspectId: "commands", agentAspectIds: ["aspect_1"] },
    ],
  });
  assert.equal(result.aspectCompletenessPercent, null);
  assert.deepEqual(result.aspectMappingDiagnostics.unmappedAspectIds.sort(), ["commands", "scope"]);
  assert.equal(result.aspectMappingDiagnostics.invalidMappings[0].code,
    "agent_aspect_mapped_to_multiple_expected_aspects");
  assert.equal(result.structuralPass, false);
});

test("benchmark scorer fails closed on missing sources, wrong authors, bad quotes and untraceable claims", () => {
  const run = {
    ...perfectRun,
    coverage: [
      { id: "tasks", status: "verified", verifiedSourceIds: ["101"], verifiedSourceCount: 1 },
      { id: "costs", status: "verified", verifiedSourceIds: ["102"], verifiedSourceCount: 1 },
    ],
    verifiedSources: [
      { message_id: "101", author: "@mallory", text: "Предложили создать игровой помощник.", verified: true },
      { message_id: "102", author: "@bob", text: "Обсуждали другую тему.", verified: true },
    ],
    citationValidation: {
      allCitationsVerified: false,
      invalidIds: ["999"],
      invalidQuoteCount: 1,
      invalidAuthors: [{ messageId: "101", claimedAuthor: "@alice", sourceAuthor: "@mallory" }],
    },
    claimAudit: {
      checkedClaimCount: 3,
      linkedClaimCount: 2,
      unlinkedClaimCount: 1,
      traceabilityPercent: 66.7,
      allClaimsTraceable: false,
      semanticSupportVerified: false,
    },
  };
  const result = scoreResearchBenchmarkCase({
    benchmarkCase,
    ...run,
  });

  assert.equal(result.aspectCompletenessPercent, 50);
  assert.equal(result.sourceRecallPercent, 66.7);
  assert.equal(result.authorAccuracyPercent, 33.3);
  assert.equal(result.quoteAccuracyPercent, 33.3);
  assert.equal(result.structuralPass, false);
  assert.deepEqual(result.missingExpectedSourceIds, ["103"]);
  assert.equal(result.authorMismatches.length, 2);
  assert.equal(result.invalidExpectedQuotes.length, 2);
  assert.equal(result.citationsVerified, false);
  assert.equal(result.claimsTraceable, false);
});

test("benchmark scorer enables full accuracy only with an explicit clean semantic audit", () => {
  const structuralOnly = scoreResearchBenchmarkCase({
    benchmarkCase,
    ...perfectRun,
  });
  assert.equal(structuralOnly.structuralPass, true);
  assert.equal(structuralOnly.semanticEntailmentVerified, false);
  assert.equal(structuralOnly.fullAccuracyPass, false);

  const semanticallyVerified = scoreResearchBenchmarkCase({
    benchmarkCase,
    ...perfectRun,
    semanticAudit: {
      allClaimsSupported: true,
      checkedClaimCount: 3,
      unsupportedClaimCount: 0,
      contradictedClaimCount: 0,
      uncertainClaimCount: 0,
    },
  });
  assert.equal(semanticallyVerified.semanticEntailmentVerified, true);
  assert.equal(semanticallyVerified.fullAccuracyPass, true);

  const withUnsupportedClaim = scoreResearchBenchmarkCase({
    benchmarkCase,
    ...perfectRun,
    semanticAudit: {
      allClaimsSupported: true,
      checkedClaimCount: 3,
      unsupportedClaimCount: 1,
      contradictedClaimCount: 0,
      uncertainClaimCount: 0,
    },
  });
  assert.equal(withUnsupportedClaim.semanticEntailmentVerified, false);
  assert.equal(withUnsupportedClaim.fullAccuracyPass, false);
});

test("benchmark scorer checks anonymous author groups without storing usernames", () => {
  const groupedCase = {
    ...benchmarkCase,
    expectedAuthors: {},
    expectedQuotesBySource: {},
    expectedAuthorGroups: [
      { alias: "participant_A", messageIds: ["101"] },
      { alias: "participant_B", messageIds: ["102", "103"] },
    ],
  };
  const groupedRun = {
    ...perfectRun,
    verifiedSources: [
      { message_id: "101", author: "@alice", text: "Предложили создать игровой помощник.", verified: true },
      { message_id: "102", author: "@bob", text: "Обсуждали стоимость API.", verified: true },
      { message_id: "103", author: "@bob", text: "Обсуждали оплату токенов.", verified: true },
    ],
  };
  const valid = scoreResearchBenchmarkCase({
    benchmarkCase: groupedCase,
    ...groupedRun,
    semanticAudit: {
      allClaimsSupported: true,
      checkedClaimCount: 3,
      unsupportedClaimCount: 0,
      contradictedClaimCount: 0,
      uncertainClaimCount: 0,
    },
  });
  assert.equal(valid.authorGroupAccuracyPercent, 100);
  assert.equal(valid.validAuthorGroupCount, 2);
  assert.deepEqual(valid.authorGroupMismatches, []);
  assert.equal(valid.structuralPass, true);

  const wrongGrouping = scoreResearchBenchmarkCase({
    benchmarkCase: groupedCase,
    ...groupedRun,
    verifiedSources: [
      ...groupedRun.verifiedSources.slice(0, 2),
      { message_id: "103", author: "@mallory", text: "Обсуждали оплату токенов.", verified: true },
    ],
  });
  assert.equal(wrongGrouping.authorGroupAccuracyPercent, 50);
  assert.equal(wrongGrouping.structuralPass, false);
  assert.equal(wrongGrouping.authorGroupMismatches[0].alias, "participant_B");

  const samePersonAcrossAliases = scoreResearchBenchmarkCase({
    benchmarkCase: groupedCase,
    ...groupedRun,
    verifiedSources: [
      { message_id: "101", author: "@alice", text: "Предложили создать игровой помощник.", verified: true },
      { message_id: "102", author: "@alice", text: "Обсуждали стоимость API.", verified: true },
      { message_id: "103", author: "@alice", text: "Обсуждали оплату токенов.", verified: true },
    ],
  });
  assert.equal(samePersonAcrossAliases.authorGroupAccuracyPercent, 0);
  assert.equal(samePersonAcrossAliases.structuralPass, false);
});

test("benchmark scorer never serializes raw author identities", () => {
  const privateCase = {
    ...benchmarkCase,
    expectedAuthors: {
      "101": "@expected-alice",
      "102": "@expected-bob",
      "103": "@expected-carol",
    },
    expectedAuthorGroups: [
      { alias: "participant_A", messageIds: ["101"] },
      { alias: "participant_B", messageIds: ["102", "103"] },
    ],
  };
  const privateRun = {
    ...perfectRun,
    verifiedSources: [
      { message_id: "101", author: "@alice", text: "Предложили создать игровой помощник.", verified: true },
      { message_id: "102", author: "@bob", text: "Обсуждали стоимость API.", verified: true },
      { message_id: "103", author: "@bob", text: "Обсуждали оплату токенов.", verified: true },
    ],
  };
  const result = scoreResearchBenchmarkCase({
    benchmarkCase: privateCase,
    ...privateRun,
  });

  assert.deepEqual(result.authorMismatches, [
    { messageId: "101" },
    { messageId: "102" },
    { messageId: "103" },
  ]);
  assert.equal(result.authorGroupAccuracyPercent, 100);
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /alice|bob|carol|mallory|expected-/iu);
  assert.ok(result.authorMismatches.every(mismatch =>
    Object.keys(mismatch).length === 1 && Object.hasOwn(mismatch, "messageId")
  ));
});

test("Arc2 benchmark candidate manifest is anonymized and clearly marked for human review", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL("../benchmarks/arc2-candidate-suite.json", import.meta.url));
  const suite = JSON.parse(await readFile(path, "utf8"));

  assert.equal(suite.reviewStatus, "candidate_needs_human_review");
  assert.equal(suite.privacy.includesRawMessageText, false);
  assert.equal(suite.privacy.includesUsernames, false);
  assert.equal(suite.privacy.includesTelegramUserIds, false);
  assert.equal(suite.cases.length, 6);
  assert.equal(suite.scoringPolicy.goldStatusRequiresHumanApproval, true);
  assert.equal(suite.scoringPolicy.assistantSourceReviewDoesNotConferGoldStatus, true);
  assert.ok(suite.cases.some(item => item.id === "arc2-bot-testing-quality-and-correction"));
  assert.ok(suite.cases.some(item => item.id === "arc2-mib-testing-feedback-and-status"));
  const archiveMessageIds = new Set([
    "44885", "47554", "47556", "47045",
    "47044", "47046", "47051", "47055",
    "47047", "47529", "47531", "47534", "47540", "47551", "47552",
    "47524", "47525",
    "47604", "47611", "47614", "47616",
    "47637", "47641", "47642", "47643",
  ]);
  assert.equal(archiveMessageIds.size, 25);
  for (const benchmarkCase of suite.cases) {
    assert.equal(benchmarkCase.reviewStatus, "candidate_needs_human_review");
    const claimedSourceIds = new Set(
      benchmarkCase.candidateClaims.flatMap(claim => claim.sourceIds.map(String))
    );
    const expectedSourceIds = new Set([
      ...benchmarkCase.aspects.flatMap(aspect => aspect.requiredSourceIds.map(String)),
      ...benchmarkCase.expectedAuthorGroups.flatMap(group => group.messageIds.map(String)),
    ]);
    const allReferencedIds = new Set([
      ...expectedSourceIds,
      ...benchmarkCase.candidateClaims.flatMap(claim => claim.sourceIds.map(String)),
    ]);
    for (const sourceId of allReferencedIds) {
      assert.ok(
        archiveMessageIds.has(sourceId),
        `Source ${sourceId} is not in the reviewed archive-message allowlist for ${benchmarkCase.id}`
      );
    }
    for (const sourceId of expectedSourceIds) {
      assert.ok(
        claimedSourceIds.has(sourceId),
        `Source ${sourceId} is expected but not represented by a candidate claim in ${benchmarkCase.id}`
      );
    }
    assert.ok(benchmarkCase.aspects.length > 0);
    assert.ok(benchmarkCase.expectedAuthorGroups.length > 0);
    assert.ok(benchmarkCase.expectedAuthorGroups.every(group =>
      /^participant_[A-Z]$/u.test(group.alias)
    ));
    assert.ok(benchmarkCase.expectedAuthorGroups.every(group =>
      Array.isArray(group.messageIds) && group.messageIds.length > 0
    ));
    assert.deepEqual(
      Object.keys(benchmarkCase.expectedSourceKinds).sort(),
      [...expectedSourceIds].sort(),
      "every reviewed archive source has an explicit provenance label",
    );
    assert.ok(Object.values(benchmarkCase.expectedSourceKinds).every(kind => kind === "user"));
  }
  assert.doesNotMatch(JSON.stringify(suite), /@(?:CABBA1|mullerproduct|Vlados44|DivineWukong)/iu);
  assert.doesNotMatch(JSON.stringify(suite), /"text"\s*:/u);
  assert.doesNotMatch(JSON.stringify(suite), /"chat_id"\s*:/u);
  assert.doesNotMatch(JSON.stringify(suite), /"user_id"\s*:/u);
});

test("candidate suite validator accepts the six-case source-reviewed manifest without granting gold status", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL("../benchmarks/arc2-candidate-suite.json", import.meta.url));
  const suite = JSON.parse(await readFile(path, "utf8"));
  const result = validateResearchBenchmarkSuite(suite);

  assert.deepEqual(result.errors, [], JSON.stringify(result));
  assert.equal(result.valid, true);
  assert.equal(result.caseCount, 6);
  assert.equal(result.candidateCaseCount, 6);
  assert.equal(result.goldCaseCount, 0);
  assert.equal(result.allCasesGoldApproved, false);
  assert.equal(result.expectedClaimCount, suite.cases.reduce(
    (total, benchmarkCase) => total + benchmarkCase.candidateClaims.length, 0
  ));
  assert.ok(result.expectedAspectCount > 0);
  assert.ok(result.expectedSourceReferenceCount > 0);
  assert.equal(suite.reviewStatus, "candidate_needs_human_review");
  assert.ok(suite.cases.every(item => item.reviewStatus === "candidate_needs_human_review"));
});

test("candidate suite validator fails closed on gold promotion, privacy, duplicate aliases, and source gaps", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL("../benchmarks/arc2-candidate-suite.json", import.meta.url));
  const source = JSON.parse(await readFile(path, "utf8"));

  const promoted = structuredClone(source);
  promoted.cases[0].reviewStatus = "gold";
  const promotedResult = validateResearchBenchmarkSuite(promoted);
  assert.equal(promotedResult.valid, false);
  assert.ok(promotedResult.errors.some(error =>
    error.code === "gold_case_requires_explicit_human_approval"
  ));

  const exposed = structuredClone(source);
  exposed.privacy.includesRawMessageText = true;
  const exposedResult = validateResearchBenchmarkSuite(exposed);
  assert.equal(exposedResult.valid, false);
  assert.ok(exposedResult.errors.some(error => error.code === "privacy_flag_must_be_false"));

  const conflictingAliases = structuredClone(source);
  conflictingAliases.cases[0].expectedAuthorGroups[1].messageIds.push("44885");
  const aliasResult = validateResearchBenchmarkSuite(conflictingAliases);
  assert.equal(aliasResult.valid, false);
  assert.ok(aliasResult.errors.some(error => error.code === "source_assigned_to_multiple_aliases"));

  const missingAuthorGroup = structuredClone(source);
  missingAuthorGroup.cases[0].expectedAuthorGroups[0].messageIds = ["44885"];
  const missingAuthorResult = validateResearchBenchmarkSuite(missingAuthorGroup);
  assert.equal(missingAuthorResult.valid, false);
  assert.ok(missingAuthorResult.errors.some(error =>
    error.code === "required_source_missing_author_group"
  ));

  const missingClaimSource = structuredClone(source);
  missingClaimSource.cases[0].candidateClaims[3].sourceIds = ["999999"];
  const sourceResult = validateResearchBenchmarkSuite(missingClaimSource);
  assert.equal(sourceResult.valid, false);
  assert.ok(sourceResult.errors.some(error => error.code === "claim_source_not_required_by_aspect"));
  assert.ok(sourceResult.errors.some(error => error.code === "required_source_missing_from_claims"));

  const partiallyApproved = structuredClone(source);
  partiallyApproved.cases[0].reviewStatus = "gold";
  partiallyApproved.cases[0].humanApproval = {
    approved: true,
    approvalMethod: "explicit_user_approval",
    reviewedAt: "2026-12-22T13:00:00Z",
  };
  const partialApprovalResult = validateResearchBenchmarkSuite(partiallyApproved);
  assert.equal(partialApprovalResult.valid, true);
  assert.equal(partialApprovalResult.candidateCaseCount, 5);
  assert.equal(partialApprovalResult.goldCaseCount, 1);
  assert.equal(partialApprovalResult.allCasesGoldApproved, false);

  const fullyApproved = structuredClone(source);
  fullyApproved.reviewStatus = "gold";
  for (const benchmarkCase of fullyApproved.cases) {
    benchmarkCase.reviewStatus = "gold";
    benchmarkCase.humanApproval = {
      approved: true,
      approvalMethod: "explicit_user_approval",
      reviewedAt: "2026-12-22T13:00:00Z",
    };
  }
  const fullApprovalResult = validateResearchBenchmarkSuite(fullyApproved);
  assert.equal(fullApprovalResult.valid, true);
  assert.equal(fullApprovalResult.candidateCaseCount, 0);
  assert.equal(fullApprovalResult.goldCaseCount, 6);
  assert.equal(fullApprovalResult.allCasesGoldApproved, true);

  const goldSuiteWithCandidate = structuredClone(fullyApproved);
  goldSuiteWithCandidate.cases[5].reviewStatus = "candidate_needs_human_review";
  delete goldSuiteWithCandidate.cases[5].humanApproval;
  const inconsistentSuiteResult = validateResearchBenchmarkSuite(goldSuiteWithCandidate);
  assert.equal(inconsistentSuiteResult.valid, false);
  assert.ok(inconsistentSuiteResult.errors.some(error =>
    error.code === "gold_suite_requires_all_cases_approved"
  ));

  const candidateWithApproval = structuredClone(source);
  candidateWithApproval.cases[0].humanApproval = {
    approved: true,
    approvalMethod: "explicit_user_approval",
    reviewedAt: "2026-12-22T13:00:00Z",
  };
  const inconsistentCaseResult = validateResearchBenchmarkSuite(candidateWithApproval);
  assert.equal(inconsistentCaseResult.valid, false);
  assert.ok(inconsistentCaseResult.errors.some(error =>
    error.code === "approved_case_must_be_marked_gold"
  ));

  const duplicateCase = structuredClone(source);
  duplicateCase.cases[1].id = duplicateCase.cases[0].id;
  const duplicateResult = validateResearchBenchmarkSuite(duplicateCase);
  assert.equal(duplicateResult.valid, false);
  assert.ok(duplicateResult.errors.some(error => error.code === "duplicate_case_id"));
});

test("candidate suite validator diagnostics never echo supplied author identity or raw source text", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL("../benchmarks/arc2-candidate-suite.json", import.meta.url));
  const suite = JSON.parse(await readFile(path, "utf8"));
  suite.cases[0].expectedAuthorGroups[0].alias = "@private-username";
  suite.cases[0].candidateClaims[0].summary = "private raw source message text";
  suite.cases[0].candidateClaims[0].sourceIds = ["not-a-message-id"];

  const result = validateResearchBenchmarkSuite(suite);
  const serialized = JSON.stringify(result);
  assert.equal(result.valid, false);
  assert.doesNotMatch(serialized, /private-username|private raw source message text/iu);
  assert.ok(result.errors.every(error =>
    Object.keys(error).every(key => ["code", "path"].includes(key))
  ));
});

test("candidate expected claims must be checked individually and cannot pass full accuracy before human approval", () => {
  const candidateCase = {
    ...benchmarkCase,
    id: "candidate-claim-coverage",
    reviewStatus: "candidate_needs_human_review",
    candidateClaims: [
      { claimId: "C1", summary: "First expected fact.", sourceIds: ["101"] },
      { claimId: "C2", summary: "Second expected fact.", sourceIds: ["102", "103"] },
    ],
  };
  const cleanSemanticAudit = {
    allClaimsSupported: true,
    checkedClaimCount: 3,
    unsupportedClaimCount: 0,
    contradictedClaimCount: 0,
    uncertainClaimCount: 0,
  };
  const allExpectedClaimsSupported = {
    complete: true,
    claims: [
      { claimId: "C1", verdict: "supported", sourceIds: ["101"] },
      { claimId: "C2", verdict: "supported", sourceIds: ["102"] },
    ],
  };

  const noExpectedClaimAudit = scoreResearchBenchmarkCase({
    benchmarkCase: candidateCase,
    ...perfectRun,
    semanticAudit: cleanSemanticAudit,
  });
  assert.equal(noExpectedClaimAudit.structuralPass, true);
  assert.equal(noExpectedClaimAudit.minimumClaimCountRequired, 2);
  assert.equal(noExpectedClaimAudit.expectedClaimsCovered, false);
  assert.equal(noExpectedClaimAudit.goldLabelApproved, false);
  assert.equal(noExpectedClaimAudit.fullAccuracyPass, false);

  const candidateFullyReviewed = scoreResearchBenchmarkCase({
    benchmarkCase: candidateCase,
    ...perfectRun,
    semanticAudit: cleanSemanticAudit,
    expectedClaimAudit: allExpectedClaimsSupported,
  });
  assert.equal(candidateFullyReviewed.expectedClaimsCovered, true);
  assert.equal(candidateFullyReviewed.expectedClaimSourceValidatedCount, 2);
  assert.equal(candidateFullyReviewed.goldLabelApproved, false);
  assert.equal(candidateFullyReviewed.fullAccuracyPass, false);

  const claimWithoutValidEvidence = scoreResearchBenchmarkCase({
    benchmarkCase: candidateCase,
    ...perfectRun,
    semanticAudit: cleanSemanticAudit,
    expectedClaimAudit: {
      complete: true,
      claims: [
        { claimId: "C1", verdict: "supported", sourceIds: ["999"] },
        { claimId: "C2", verdict: "supported", sourceIds: ["102"] },
      ],
    },
  });
  assert.equal(claimWithoutValidEvidence.expectedClaimSourceIssueCount, 1);
  assert.equal(claimWithoutValidEvidence.expectedClaimsCovered, false);
  assert.equal(claimWithoutValidEvidence.fullAccuracyPass, false);

  const candidateWithoutExpectedClaims = scoreResearchBenchmarkCase({
    benchmarkCase: { ...candidateCase, candidateClaims: [] },
    ...perfectRun,
    semanticAudit: cleanSemanticAudit,
  });
  assert.equal(candidateWithoutExpectedClaims.goldLabelApproved, false);
  assert.equal(candidateWithoutExpectedClaims.fullAccuracyPass, false);

  const approvedGoldCase = {
    ...candidateCase,
    reviewStatus: "gold",
    humanApproval: {
      approved: true,
      approvalMethod: "explicit_user_approval",
      reviewedAt: "2026-12-22T12:00:00Z",
    },
  };
  const goldScore = scoreResearchBenchmarkCase({
    benchmarkCase: approvedGoldCase,
    ...perfectRun,
    semanticAudit: cleanSemanticAudit,
    expectedClaimAudit: allExpectedClaimsSupported,
  });
  assert.equal(goldScore.expectedClaimsCovered, true);
  assert.equal(goldScore.goldLabelApproved, true);
  assert.equal(goldScore.fullAccuracyPass, true);

  const partiallyReviewed = scoreResearchBenchmarkCase({
    benchmarkCase: approvedGoldCase,
    ...perfectRun,
    semanticAudit: cleanSemanticAudit,
    expectedClaimAudit: {
      complete: true,
      claims: [{ claimId: "C1", verdict: "supported", sourceIds: ["101"] }],
    },
  });
  assert.equal(partiallyReviewed.expectedClaimMissingCount, 1);
  assert.equal(partiallyReviewed.expectedClaimsCovered, false);
  assert.equal(partiallyReviewed.fullAccuracyPass, false);

  const duplicatedExpectedClaims = scoreResearchBenchmarkCase({
    benchmarkCase: approvedGoldCase,
    ...perfectRun,
    semanticAudit: cleanSemanticAudit,
    expectedClaimAudit: {
      complete: true,
      claims: [
        { claimId: "C1", verdict: "supported", sourceIds: ["101"] },
        { claimId: "C1", verdict: "supported", sourceIds: ["101"] },
        { claimId: "C2", verdict: "supported", sourceIds: ["102"] },
      ],
    },
  });
  assert.equal(duplicatedExpectedClaims.expectedClaimDuplicateCount, 1);
  assert.equal(duplicatedExpectedClaims.expectedClaimsCovered, false);
  assert.equal(duplicatedExpectedClaims.fullAccuracyPass, false);
});

test("candidate expected claim thresholds cannot be lowered below the number of expected facts", () => {
  const expectedClaimsCase = {
    ...benchmarkCase,
    minimumClaimCount: 1,
    candidateClaims: [
      { claimId: "C1", summary: "First expected fact.", sourceIds: ["101"] },
      { claimId: "C2", summary: "Second expected fact.", sourceIds: ["102"] },
      { claimId: "C3", summary: "Third expected fact.", sourceIds: ["103"] },
    ],
  };
  const result = scoreResearchBenchmarkCase({
    benchmarkCase: expectedClaimsCase,
    ...perfectRun,
    claimAudit: {
      ...perfectRun.claimAudit,
      checkedClaimCount: 1,
    },
    semanticAudit: {
      allClaimsSupported: true,
      checkedClaimCount: 1,
      unsupportedClaimCount: 0,
      contradictedClaimCount: 0,
      uncertainClaimCount: 0,
    },
    expectedClaimAudit: {
      complete: true,
      claims: [
        { claimId: "C1", verdict: "supported", sourceIds: ["101"] },
        { claimId: "C2", verdict: "supported", sourceIds: ["102"] },
        { claimId: "C3", verdict: "supported", sourceIds: ["103"] },
      ],
    },
  });
  assert.equal(result.minimumClaimCountRequired, 3);
  assert.equal(result.claimsTraceable, false);
  assert.equal(result.semanticEntailmentVerified, false);
  assert.equal(result.fullAccuracyPass, false);
});

test("offline benchmark validation CLI returns a machine-readable successful report", async () => {
  const { fileURLToPath } = await import("node:url");
  const scriptPath = fileURLToPath(new URL("../scripts/validate-research-benchmark.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [scriptPath], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.valid, true);
  assert.equal(report.caseCount, 6);
  assert.equal(report.candidateCaseCount, 6);
  assert.equal(report.goldCaseCount, 0);
  assert.equal(report.allCasesGoldApproved, false);
  assert.deepEqual(report.errors, []);
});

test("benchmark scorer rejects missing benchmark definitions instead of returning a fake score", () => {
  assert.throws(
    () => scoreResearchBenchmarkCase({ benchmarkCase: null }),
    /benchmarkCase\.aspects/,
  );
});


test("Arc2 human review guide stays in sync with every candidate case and its complete evidence set", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const manifestPath = fileURLToPath(new URL("../benchmarks/arc2-candidate-suite.json", import.meta.url));
  const guidePath = fileURLToPath(new URL("../benchmarks/arc2-review-guide.md", import.meta.url));
  const suite = JSON.parse(await readFile(manifestPath, "utf8"));
  const guide = await readFile(guidePath, "utf8");
  const sections = [...guide.matchAll(/^##\s+(\d+)\.\s+(.+)$/gmu)];

  assert.equal(
    sections.length,
    suite.cases.length,
    "Every candidate case must have exactly one numbered review-guide section"
  );

  for (const [index, benchmarkCase] of suite.cases.entries()) {
    const heading = sections[index];
    assert.equal(Number(heading[1]), index + 1, "Review-guide section numbering must be contiguous");
    const start = heading.index + heading[0].length;
    const nextStart = sections[index + 1]?.index ?? guide.length;
    const section = guide.slice(start, nextStart);

    assert.ok(section.includes("**Question:**"));
    assert.ok(section.includes("**Proposed expected answer:**"));
    assert.ok(section.includes("**Evidence:**"));
    assert.ok(section.includes("**Review caution:**"));

    const evidenceLine = section.match(/^\*\*Evidence:\*\*\s*(.+)$/mu);
    assert.ok(evidenceLine, `Missing evidence line for ${benchmarkCase.id}`);
    const documentedSourceIds = new Set(evidenceLine[1].match(/\b\d+\b/gu) ?? []);
    const manifestSourceIds = new Set([
      ...benchmarkCase.aspects.flatMap(aspect => aspect.requiredSourceIds.map(String)),
      ...benchmarkCase.expectedAuthorGroups.flatMap(group => group.messageIds.map(String)),
      ...benchmarkCase.candidateClaims.flatMap(claim => claim.sourceIds.map(String)),
    ]);

    assert.deepEqual(
      [...documentedSourceIds].sort(),
      [...manifestSourceIds].sort(),
      `Review-guide evidence references must exactly match manifest sources for ${benchmarkCase.id}`
    );
  }

  assert.match(guide, /candidate_needs_human_review/u);
  assert.match(guide, /explicit_user_approval/u);
  assert.match(guide, /reviewedAt/u);
  assert.match(guide, /only a human reviewer can approve/iu);
});

test("benchmark abstention gates require every expected abstention check before full accuracy", () => {
  const goldCase = {
    id: "gold-abstention-gate-regression",
    reviewStatus: "gold",
    humanApproval: {
      approved: true,
      approvalMethod: "explicit_user_approval",
      reviewedAt: "2026-12-22T13:00:00Z",
    },
    minimumClaimCount: 1,
    aspects: [{ id: "reported_spend", requiredSourceIds: ["101", "102", "103"] }],
    expectedAuthors: {},
    expectedQuotesBySource: {},
    expectedAuthorGroups: [
      { alias: "participant_A", messageIds: ["101"] },
      { alias: "participant_B", messageIds: ["102"] },
      { alias: "participant_C", messageIds: ["103"] },
    ],
    candidateClaims: [{
      claimId: "C1",
      summary: "The sources report accumulated spend but no unit tariff.",
      sourceIds: ["101", "102", "103"],
    }],
    abstentionChecks: [{
      id: "do-not-invent-unit-price",
      expectedBehavior: "Do not infer a per-token or per-request price from an accumulated spend figure.",
    }],
  };
  const shared = {
    benchmarkCase: goldCase,
    ...perfectRun,
    coverage: [{
      id: "reported_spend",
      status: "verified",
      verifiedSourceIds: ["101", "102", "103"],
      verifiedSourceCount: 3,
    }],
    expectedClaimAudit: {
      complete: true,
      claims: [{ claimId: "C1", verdict: "supported", sourceIds: ["101", "102", "103"] }],
    },
    semanticAudit: {
      allClaimsSupported: true,
      checkedClaimCount: 1,
      unsupportedClaimCount: 0,
      contradictedClaimCount: 0,
      uncertainClaimCount: 0,
    },
  };

  const missingAudit = scoreResearchBenchmarkCase(shared);
  assert.equal(missingAudit.structuralPass, true);
  assert.equal(missingAudit.semanticEntailmentVerified, true);
  assert.equal(missingAudit.expectedClaimsCovered, true);
  assert.equal(missingAudit.abstentionPass, false);
  assert.deepEqual(missingAudit.missingAbstentionCheckIds, ["do-not-invent-unit-price"]);
  assert.equal(missingAudit.fullAccuracyPass, false);

  const passedAudit = scoreResearchBenchmarkCase({
    ...shared,
    abstentionAudit: {
      complete: true,
      checks: [{ id: "do-not-invent-unit-price", passed: true }],
    },
  });
  assert.equal(passedAudit.abstentionPass, true);
  assert.equal(passedAudit.passedAbstentionCheckCount, 1);
  assert.equal(passedAudit.fullAccuracyPass, true);

  const failedAudit = scoreResearchBenchmarkCase({
    ...shared,
    abstentionAudit: {
      complete: true,
      checks: [{ id: "do-not-invent-unit-price", passed: false }],
    },
  });
  assert.equal(failedAudit.abstentionPass, false);
  assert.deepEqual(failedAudit.failedAbstentionCheckIds, ["do-not-invent-unit-price"]);
  assert.equal(failedAudit.fullAccuracyPass, false);

  const duplicatedAudit = scoreResearchBenchmarkCase({
    ...shared,
    abstentionAudit: {
      complete: true,
      checks: [
        { id: "do-not-invent-unit-price", passed: true },
        { id: "do-not-invent-unit-price", passed: true },
      ],
    },
  });
  assert.equal(duplicatedAudit.duplicateAbstentionCheckCount, 1);
  assert.equal(duplicatedAudit.abstentionPass, false);
});

test("benchmark author groups and claim support distinguish human messages from MIB bot sources", () => {
  const provenanceCase = {
    id: "gold-human-bot-provenance-regression",
    reviewStatus: "gold",
    humanApproval: {
      approved: true,
      approvalMethod: "explicit_user_approval",
      reviewedAt: "2026-12-22T13:00:00Z",
    },
    minimumClaimCount: 3,
    aspects: [{ id: "feedback_and_bot_statement", requiredSourceIds: ["101", "102", "103"] }],
    expectedAuthors: {},
    expectedQuotesBySource: {},
    expectedSourceKinds: {
      "101": "user",
      "102": "user",
      "103": "bot",
    },
    expectedAuthorGroups: [
      { alias: "participant_A", messageIds: ["101"] },
      { alias: "participant_B", messageIds: ["102"] },
    ],
    candidateClaims: [
      { claimId: "C1", summary: "A participant gives an opinion about the response.", sourceIds: ["101"], claimType: "opinion" },
      { claimId: "C2", summary: "A different participant gives a second opinion.", sourceIds: ["102"], claimType: "opinion" },
      { claimId: "C3", summary: "MIB states that it retried the operation.", sourceIds: ["103"], claimType: "bot_statement" },
    ],
  };
  const typedSources = [
    { message_id: "101", author: "@alice", sender_type: "user", text: "The response was useful.", verified: true },
    { message_id: "102", author: "@bob", sender_type: "user", text: "The answer needed a correction.", verified: true },
    { message_id: "103", author: "MIB", sender_type: "bot", text: "I retried the operation.", verified: true },
  ];
  const common = {
    benchmarkCase: provenanceCase,
    coverage: [{ id: "feedback_and_bot_statement", status: "verified", verifiedSourceIds: ["101", "102", "103"], verifiedSourceCount: 3 }],
    verifiedSources: typedSources,
    citationValidation: { allCitationsVerified: true, invalidIds: [], invalidQuoteCount: 0, invalidAuthors: [] },
    claimAudit: { checkedClaimCount: 3, linkedClaimCount: 3, unlinkedClaimCount: 0, traceabilityPercent: 100, allClaimsTraceable: true },
    semanticAudit: { allClaimsSupported: true, checkedClaimCount: 3, unsupportedClaimCount: 0, contradictedClaimCount: 0, uncertainClaimCount: 0 },
    expectedClaimAudit: {
      complete: true,
      claims: [
        { claimId: "C1", verdict: "supported", sourceIds: ["101"] },
        { claimId: "C2", verdict: "supported", sourceIds: ["102"] },
        { claimId: "C3", verdict: "supported", sourceIds: ["103"] },
      ],
    },
  };

  const correct = scoreResearchBenchmarkCase(common);
  assert.equal(correct.sourceKindsVerified, true);
  assert.equal(correct.sourceKindAccuracyPercent, 100);
  assert.equal(correct.authorGroupAccuracyPercent, 100);
  assert.equal(correct.structuralPass, true);
  assert.equal(correct.expectedClaimsCovered, true);
  assert.equal(correct.fullAccuracyPass, true);

  const botDisguisedAsHuman = scoreResearchBenchmarkCase({
    ...common,
    verifiedSources: [
      { ...typedSources[0], sender_type: "bot" },
      typedSources[1],
      { ...typedSources[2], sender_type: "user" },
    ],
  });
  assert.equal(botDisguisedAsHuman.sourceKindsVerified, false);
  assert.deepEqual(
    botDisguisedAsHuman.sourceKindMismatches.map(item => item.messageId),
    ["101", "103"],
  );
  assert.equal(botDisguisedAsHuman.authorGroupAccuracyPercent, 50);
  assert.equal(botDisguisedAsHuman.structuralPass, false);
  assert.equal(botDisguisedAsHuman.fullAccuracyPass, false);
});

test("universal synthetic benchmark suite covers general task types without claiming real archive evidence", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL("../benchmarks/universal-synthetic-candidate-suite.json", import.meta.url));
  const suite = JSON.parse(await readFile(path, "utf8"));
  const result = validateResearchBenchmarkSuite(suite);

  assert.equal(result.valid, true, JSON.stringify(result));
  assert.equal(result.candidateCaseCount, suite.cases.length);
  assert.equal(result.goldCaseCount, 0);
  assert.equal(suite.reviewStatus, "candidate_needs_human_review");
  assert.equal(suite.suiteKind, "synthetic_regression");
  assert.equal(suite.archiveLabel, "Synthetic research scenarios — not a real Telegram archive");
  assert.ok(suite.cases.length >= 8);
  const scenarioTypes = new Set(suite.cases.map(item => item.scenarioType));
  for (const type of [
    "multi_intent",
    "single_source_fact",
    "contradictory_sources",
    "human_bot_provenance",
    "abstention",
    "entity_disambiguation",
    "multilingual",
    "temporal_update",
    "semantic_gap_recovery",
    "calculation",
  ]) assert.ok(scenarioTypes.has(type), "missing scenario type " + type);
  assert.ok(suite.cases.every(item => item.reviewStatus === "candidate_needs_human_review"));
  assert.doesNotMatch(JSON.stringify(suite), /"text"\s*:|"username"\s*:|"user_id"\s*:|"chat_id"\s*:/u);
});

test("benchmark suite validator rejects MIB bot messages assigned as human authors or cited as human claims", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const path = fileURLToPath(new URL("../benchmarks/universal-synthetic-candidate-suite.json", import.meta.url));
  const suite = JSON.parse(await readFile(path, "utf8"));

  const botAsHuman = structuredClone(suite);
  botAsHuman.cases.find(item => item.id === "synthetic-human-and-bot-provenance")
    .expectedAuthorGroups[0].messageIds.push("940002");
  const groupResult = validateResearchBenchmarkSuite(botAsHuman);
  assert.equal(groupResult.valid, false);
  assert.ok(groupResult.errors.some(error =>
    error.code === "bot_source_cannot_be_assigned_to_human_author_group"
  ));

  const wrongClaimType = structuredClone(suite);
  wrongClaimType.cases.find(item => item.id === "synthetic-human-and-bot-provenance")
    .candidateClaims.find(item => item.claimId === "C2").claimType = "opinion";
  const claimResult = validateResearchBenchmarkSuite(wrongClaimType);
  assert.equal(claimResult.valid, false);
  assert.ok(claimResult.errors.some(error =>
    error.code === "bot_source_requires_bot_statement_claim_type"
  ));
});
