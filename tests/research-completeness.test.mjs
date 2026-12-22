import test from "node:test";
import assert from "node:assert/strict";
import { hasAdequateSourceSample, hasIncompleteEvidence, selectFairSourceIds, summarizeAspectCompleteness } from "../src/research-completeness.js";

test("separates the presence of answer sections from source-backed evidence completeness", () => {
  const result = summarizeAspectCompleteness(
    { checkedAspectCount: 6, totalAspectCount: 6, missingAspectIds: [] },
    [
      { id: "requested_1", status: "verified", requiresFollowUp: false },
      { id: "requested_2", status: "verified", requiresFollowUp: true },
      { id: "requested_3", status: "verified", requiresFollowUp: false },
      { id: "requested_4", status: "verified", requiresFollowUp: true },
      { id: "requested_5", status: "no_hits", requiresFollowUp: true },
      { id: "requested_6", status: "unverified", requiresFollowUp: true },
    ],
  );

  assert.equal(result.checkedAspectCount, 6);
  assert.equal(result.totalAspectCount, 6);
  assert.equal(result.evidenceCompleteAspectCount, 2);
  assert.deepEqual(result.evidenceIncompleteAspectIds, [
    "requested_2", "requested_4", "requested_5", "requested_6",
  ]);
  assert.equal(hasIncompleteEvidence(result), true);
});

test("treats a missing status or follow-up flag as incomplete evidence", () => {
  const result = summarizeAspectCompleteness(
    { checkedAspectCount: 1, totalAspectCount: 1, missingAspectIds: [] },
    [{ id: "scope" }],
  );
  assert.equal(result.evidenceCompleteAspectCount, 0);
  assert.deepEqual(result.evidenceIncompleteAspectIds, ["scope"]);
  assert.equal(hasIncompleteEvidence(result), true);
});

test("accepts evidence-complete aspects when every source ledger is sufficient", () => {
  const result = summarizeAspectCompleteness(
    { checkedAspectCount: 2, totalAspectCount: 2, missingAspectIds: [] },
    [
      { id: "scope", status: "verified", requiresFollowUp: false },
      { id: "tasks", status: "verified", requiresFollowUp: false },
    ],
  );
  assert.equal(result.evidenceCompleteAspectCount, 2);
  assert.deepEqual(result.evidenceIncompleteAspectIds, []);
  assert.equal(hasIncompleteEvidence(result), false);
});


test("accepts a bounded representative source sample without requiring every broad search hit", () => {
  assert.equal(hasAdequateSourceSample({
    matchedCount: 29,
    sampledMessageCount: 15,
    verifiedSourceCount: 5,
  }), true);
  assert.equal(hasAdequateSourceSample({
    matchedCount: 29,
    sampledMessageCount: 15,
    verifiedSourceCount: 4,
  }), false);
  assert.equal(hasAdequateSourceSample({
    matchedCount: 29,
    sampledMessageCount: 3,
    verifiedSourceCount: 2,
  }), false);
  assert.equal(hasAdequateSourceSample({
    matchedCount: 4,
    sampledMessageCount: 4,
    verifiedSourceCount: 1,
  }), false);
  assert.equal(hasAdequateSourceSample({
    matchedCount: 1,
    sampledMessageCount: 1,
    verifiedSourceCount: 1,
  }), false);
  assert.equal(hasAdequateSourceSample({
    matchedCount: 3,
    sampledMessageCount: 3,
    verifiedSourceCount: 2,
  }), true);
});


test("selects sources fairly across aspects and skips already verified or duplicate IDs", () => {
  const selected = selectFairSourceIds({
    aspectIds: ["one", "two", "three"],
    candidateIdsByAspect: new Map([
      ["one", ["101", "102", "103", "104", "105", "106", "107"]],
      ["two", ["201", "202"]],
      ["three", ["301", "302"]],
    ]),
    verifiedSourceIds: ["101", "201"],
    limit: 5,
  });
  assert.deepEqual(selected, ["102", "202", "301", "103", "302"]);
});
