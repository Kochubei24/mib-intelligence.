import test from "node:test";
import assert from "node:assert/strict";
import { validateSemanticClaimAudit } from "../src/semantic-claim-audit.js";

const expectedClaims = [
  {
    claimId: "C1",
    text: "Участник предложил создать помощника.",
    verifiedSourceIds: ["101"],
  },
  {
    claimId: "C2",
    text: "Другой участник обсуждал стоимость API.",
    verifiedSourceIds: ["102"],
  },
];
const verifiedSources = [
  { message_id: "101", author: "@alice", text: "Предложили создать помощника.", verified: true },
  { message_id: "102", author: "@bob", text: "Обсуждали стоимость API.", verified: true },
];

test("semantic audit accepts only a complete supported verdict set with exact verified source references", () => {
  const result = validateSemanticClaimAudit({
    expectedClaims,
    verifiedSources,
    responseText: JSON.stringify({
      claims: [
        { claim_id: "C1", verdict: "supported", source_ids: ["101"], reason: "Source directly states the proposal." },
        { claim_id: "C2", verdict: "supported", source_ids: ["102"], reason: "Source directly discusses API cost." },
      ],
    }),
  });

  assert.equal(result.status, "all_supported");
  assert.equal(result.checkedClaimCount, 2);
  assert.equal(result.supportedClaimCount, 2);
  assert.equal(result.allClaimsReviewed, true);
  assert.equal(result.allClaimsSupported, true);
  assert.equal(result.invalidSourceReferenceCount, 0);
});

test("semantic audit fails closed for unsupported, contradicted and uncertain claims", () => {
  const result = validateSemanticClaimAudit({
    expectedClaims,
    verifiedSources,
    responseText: JSON.stringify({
      claims: [
        { claim_id: "C1", verdict: "supported", source_ids: ["101"] },
        { claim_id: "C2", verdict: "unsupported", source_ids: ["102"], reason: "No price value is present." },
      ],
    }),
  });

  assert.equal(result.status, "needs_revision");
  assert.equal(result.allClaimsReviewed, true);
  assert.equal(result.allClaimsSupported, false);
  assert.equal(result.unsupportedClaimCount, 1);
});

test("semantic audit rejects citation substitution and source IDs not assigned to the claim", () => {
  const result = validateSemanticClaimAudit({
    expectedClaims,
    verifiedSources,
    responseText: JSON.stringify({
      claims: [
        { claim_id: "C1", verdict: "supported", source_ids: ["102"] },
        { claim_id: "C2", verdict: "supported", source_ids: ["999"] },
      ],
    }),
  });

  assert.equal(result.allClaimsSupported, false);
  assert.equal(result.invalidSourceReferenceCount, 2);
  assert.equal(result.claims.every(claim => claim.verdict === "uncertain"), true);
});

test("semantic audit rejects missing, duplicate and unexpected claim records", () => {
  const result = validateSemanticClaimAudit({
    expectedClaims,
    verifiedSources,
    responseText: JSON.stringify({
      claims: [
        { claim_id: "C1", verdict: "supported", source_ids: ["101"] },
        { claim_id: "C1", verdict: "supported", source_ids: ["101"] },
        { claim_id: "C3", verdict: "supported", source_ids: ["102"] },
      ],
    }),
  });

  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.missingClaimIds, ["C2"]);
  assert.deepEqual(result.unexpectedClaimIds, ["C3"]);
  assert.deepEqual(result.duplicateClaimIds, ["C1"]);
  assert.equal(result.claims.find(claim => claim.claimId === "C1").verdict, "uncertain");
  assert.equal(result.allClaimsSupported, false);
});

test("semantic audit rejects malformed JSON and supported claims without evidence", () => {
  const malformed = validateSemanticClaimAudit({
    expectedClaims,
    verifiedSources,
    responseText: "not-json",
  });
  assert.equal(malformed.status, "invalid_response");

  const noEvidence = validateSemanticClaimAudit({
    expectedClaims: [{ claimId: "C1", text: "Неподкреплённое утверждение.", verifiedSourceIds: [] }],
    verifiedSources,
    responseText: JSON.stringify({
      claims: [{ claim_id: "C1", verdict: "supported", source_ids: [] }],
    }),
  });
  assert.equal(noEvidence.status, "needs_revision");
  assert.equal(noEvidence.allClaimsSupported, false);
  assert.equal(noEvidence.invalidSourceReferenceCount, 1);
});
