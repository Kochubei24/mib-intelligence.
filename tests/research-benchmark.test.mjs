import test from "node:test";
import assert from "node:assert/strict";
import { scoreResearchBenchmarkCase } from "../src/research-benchmark.js";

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
  for (const benchmarkCase of suite.cases) {
    assert.equal(benchmarkCase.reviewStatus, "candidate_needs_human_review");
    const claimedSourceIds = new Set(
      benchmarkCase.candidateClaims.flatMap(claim => claim.sourceIds.map(String))
    );
    const expectedSourceIds = new Set([
      ...benchmarkCase.aspects.flatMap(aspect => aspect.requiredSourceIds.map(String)),
      ...benchmarkCase.expectedAuthorGroups.flatMap(group => group.messageIds.map(String)),
    ]);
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
  }
  assert.doesNotMatch(JSON.stringify(suite), /@(?:CABBA1|mullerproduct|Vlados44|DivineWukong)/iu);
  assert.doesNotMatch(JSON.stringify(suite), /"text"\s*:/u);
  assert.doesNotMatch(JSON.stringify(suite), /"chat_id"\s*:/u);
  assert.doesNotMatch(JSON.stringify(suite), /"user_id"\s*:/u);
});

test("benchmark scorer rejects missing benchmark definitions instead of returning a fake score", () => {
  assert.throws(
    () => scoreResearchBenchmarkCase({ benchmarkCase: null }),
    /benchmarkCase\.aspects/,
  );
});
