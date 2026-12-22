const VALID_VERDICTS = new Set([
  "supported",
  "unsupported",
  "contradicted",
  "uncertain",
]);

function parseJsonObject(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const withoutFence = text
    .replace(/^\x60{3}(?:json)?\s*/iu, "")
    .replace(/\s*\x60{3}$/u, "")
    .trim();
  try {
    const parsed = JSON.parse(withoutFence);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const first = withoutFence.indexOf("{");
    const last = withoutFence.lastIndexOf("}");
    if (first < 0 || last <= first) return null;
    try {
      const parsed = JSON.parse(withoutFence.slice(first, last + 1));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

/**
 * Validates the shape and evidence references of an independent semantic review.
 * The verdict itself remains a model judgement and must be measured against
 * human-labelled benchmark cases before it can be treated as reliable.
 */
export function validateSemanticClaimAudit({
  responseText,
  expectedClaims = [],
  verifiedSources = [],
}) {
  const claims = Array.isArray(expectedClaims) ? expectedClaims : [];
  if (!claims.length) {
    return {
      status: "no_claims",
      expectedClaimCount: 0,
      checkedClaimCount: 0,
      supportedClaimCount: 0,
      unsupportedClaimCount: 0,
      contradictedClaimCount: 0,
      uncertainClaimCount: 0,
      missingClaimIds: [],
      unexpectedClaimIds: [],
      duplicateClaimIds: [],
      invalidSourceReferenceCount: 0,
      allClaimsReviewed: false,
      allClaimsSupported: false,
      claims: [],
      error: "No factual claims were available for semantic review.",
    };
  }

  const parsed = parseJsonObject(responseText);
  if (!parsed || !Array.isArray(parsed.claims)) {
    return {
      status: "invalid_response",
      expectedClaimCount: claims.length,
      checkedClaimCount: 0,
      supportedClaimCount: 0,
      unsupportedClaimCount: 0,
      contradictedClaimCount: 0,
      uncertainClaimCount: 0,
      missingClaimIds: claims.map(claim => String(claim.claimId)),
      unexpectedClaimIds: [],
      duplicateClaimIds: [],
      invalidSourceReferenceCount: 0,
      allClaimsReviewed: false,
      allClaimsSupported: false,
      claims: [],
      error: "Semantic reviewer did not return the required JSON claims array.",
    };
  }

  const expectedById = new Map(claims.map(claim => [String(claim.claimId), claim]));
  const sourceById = new Map((Array.isArray(verifiedSources) ? verifiedSources : [])
    .filter(source => source && source.verified === true && source.message_id != null)
    .map(source => [String(source.message_id), source]));
  const seen = new Set();
  const duplicateClaimIds = new Set();
  const unexpectedClaimIds = new Set();
  const invalidSourceReferences = [];
  const reviewed = [];

  for (const raw of parsed.claims) {
    const claimId = String(raw?.claim_id ?? "");
    if (!expectedById.has(claimId)) {
      if (claimId) unexpectedClaimIds.add(claimId);
      continue;
    }
    if (seen.has(claimId)) {
      duplicateClaimIds.add(claimId);
      const earlierReview = reviewed.find(claim => claim.claimId === claimId);
      if (earlierReview) {
        earlierReview.verdict = "uncertain";
        earlierReview.reason = "Duplicate claim_id returned by semantic reviewer.";
      }
      continue;
    }
    seen.add(claimId);

    const expected = expectedById.get(claimId);
    const verdict = String(raw?.verdict || "").toLocaleLowerCase("en");
    const allowedSourceIds = new Set((expected.verifiedSourceIds || []).map(String));
    const claimedSourceIds = [...new Set((Array.isArray(raw?.source_ids)
      ? raw.source_ids
      : []).map(value => String(value)))];
    const invalidIds = claimedSourceIds.filter(id =>
      !allowedSourceIds.has(id) || !sourceById.has(id)
    );
    if (invalidIds.length) {
      invalidSourceReferences.push({ claimId, sourceIds: invalidIds });
    }

    const validSourceIds = claimedSourceIds.filter(id =>
      allowedSourceIds.has(id) && sourceById.has(id)
    );
    const supportedWithoutSource = verdict === "supported" && validSourceIds.length === 0;
    if (supportedWithoutSource && !invalidIds.length) {
      invalidSourceReferences.push({ claimId, sourceIds: [], reason: "supported_without_verified_source" });
    }

    const normalizedVerdict = VALID_VERDICTS.has(verdict) && !supportedWithoutSource && !invalidIds.length
      ? verdict
      : "uncertain";
    reviewed.push({
      claimId,
      verdict: normalizedVerdict,
      sourceIds: validSourceIds,
      invalidSourceIds: invalidIds,
      reason: String(raw?.reason || "").trim().slice(0, 280),
    });
  }

  const missingClaimIds = claims
    .map(claim => String(claim.claimId))
    .filter(id => !seen.has(id));
  const unexpectedClaimIdsList = [...unexpectedClaimIds];
  const duplicateClaimIdsList = [...duplicateClaimIds];
  const supportedClaimCount = reviewed.filter(claim => claim.verdict === "supported").length;
  const unsupportedClaimCount = reviewed.filter(claim => claim.verdict === "unsupported").length;
  const contradictedClaimCount = reviewed.filter(claim => claim.verdict === "contradicted").length;
  const uncertainClaimCount = reviewed.filter(claim => claim.verdict === "uncertain").length;
  const allClaimsReviewed = missingClaimIds.length === 0 &&
    unexpectedClaimIdsList.length === 0 &&
    duplicateClaimIdsList.length === 0 &&
    reviewed.length === claims.length;
  const allClaimsSupported = allClaimsReviewed &&
    supportedClaimCount === claims.length &&
    unsupportedClaimCount === 0 &&
    contradictedClaimCount === 0 &&
    uncertainClaimCount === 0 &&
    invalidSourceReferences.length === 0;

  return {
    status: !allClaimsReviewed
      ? "incomplete"
      : allClaimsSupported
        ? "all_supported"
        : "needs_revision",
    expectedClaimCount: claims.length,
    checkedClaimCount: reviewed.length,
    supportedClaimCount,
    unsupportedClaimCount,
    contradictedClaimCount,
    uncertainClaimCount,
    missingClaimIds,
    unexpectedClaimIds: unexpectedClaimIdsList,
    duplicateClaimIds: duplicateClaimIdsList,
    invalidSourceReferenceCount: invalidSourceReferences.length,
    invalidSourceReferences,
    allClaimsReviewed,
    allClaimsSupported,
    claims: reviewed,
    error: null,
  };
}
