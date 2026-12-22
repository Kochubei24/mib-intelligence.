import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(root, "..");
const suitePath = join(repoRoot, "benchmarks", "arc2-candidate-suite.json");
const scoreScript = join(repoRoot, "scripts", "score-research-benchmark.mjs");
const reviewScript = join(repoRoot, "scripts", "create-benchmark-review-template.mjs");

test("benchmark CLI creates a private review template and scores a real-export-shaped packet without granting candidate gold", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mib-benchmark-cli-"));
  try {
    const suite = JSON.parse(await readFile(suitePath, "utf8"));
    const benchmarkCase = suite.cases.find(item => item.id === "arc2-helper-overview");
    assert.ok(benchmarkCase);

    const reviewPath = join(directory, "review.json");
    const packetPath = join(directory, "agent-export.json");
    const templateResult = spawnSync(process.execPath, [
      reviewScript,
      suitePath,
      benchmarkCase.id,
      reviewPath,
    ], { encoding: "utf8" });
    assert.equal(templateResult.status, 0, templateResult.stderr);
    const review = JSON.parse(await readFile(reviewPath, "utf8"));
    assert.equal(review.benchmarkCaseId, benchmarkCase.id);
    assert.equal(review.expectedClaimAudit.complete, false);
    assert.equal(review.expectedClaimAudit.claims.length, benchmarkCase.candidateClaims.length);
    assert.equal(review.aspectMappings.length, benchmarkCase.aspects.length);
    assert.deepEqual(review.aspectMappings.map(mapping => mapping.expectedAspectId),
      benchmarkCase.aspects.map(aspect => aspect.id));
    assert.ok(review.aspectMappings.every(mapping => Array.isArray(mapping.agentAspectIds) && mapping.agentAspectIds.length === 0));
    review.aspectMappings = benchmarkCase.aspects.map(aspect => ({
      expectedAspectId: aspect.id,
      agentAspectIds: [aspect.id],
    }));

    review.expectedClaimAudit.complete = true;
    review.expectedClaimAudit.claims = review.expectedClaimAudit.claims.map(claim => ({
      claimId: claim.claimId,
      verdict: "supported",
      sourceIds: claim.allowedSourceIds,
    }));
    review.abstentionAudit.complete = true;
    review.abstentionAudit.checks = review.abstentionAudit.checks.map(check => ({
      id: check.id,
      passed: true,
    }));
    await writeFile(reviewPath, JSON.stringify(review, null, 2));

    const sourceToAlias = new Map();
    for (const group of benchmarkCase.expectedAuthorGroups) {
      for (const messageId of group.messageIds) sourceToAlias.set(String(messageId), group.alias);
    }
    const sourceIds = [...new Set([
      ...benchmarkCase.aspects.flatMap(aspect => aspect.requiredSourceIds.map(String)),
      ...benchmarkCase.candidateClaims.flatMap(claim => claim.sourceIds.map(String)),
    ])];
    const verifiedSources = sourceIds.map(id => ({
      message_id: id,
      author: "@" + sourceToAlias.get(id).toLowerCase(),
      sender_type: benchmarkCase.expectedSourceKinds?.[id] || "user",
      date: "2026-12-01T10:00:00Z",
      text: "Synthetic fixture source " + id + " contains the checked benchmark statement.",
      verified: true,
      aspectIds: benchmarkCase.aspects.filter(aspect => aspect.requiredSourceIds.includes(id)).map(aspect => aspect.id),
    }));
    const packet = {
      schemaVersion: 1,
      mode: "multi_history",
      question: benchmarkCase.question,
      answer: benchmarkCase.question + "\n\n" + verifiedSources.map(source =>
        "ID " + source.message_id + ", автор: " + source.author + "."
      ).join("\n"),
      researchStatus: "complete",
      coverage: benchmarkCase.aspects.map(aspect => ({
        id: aspect.id,
        status: "verified",
        verifiedSourceIds: aspect.requiredSourceIds.map(String),
        verifiedSourceCount: aspect.requiredSourceIds.length,
      })),
      verifiedSources,
      citationValidation: {
        checkedSourceCount: verifiedSources.length,
        invalidIds: [],
        invalidQuoteCount: 0,
        invalidAuthors: [],
        allCitationsVerified: true,
      },
      claimAudit: {
        checkedClaimCount: benchmarkCase.candidateClaims.length,
        linkedClaimCount: benchmarkCase.candidateClaims.length,
        unlinkedClaimCount: 0,
        traceabilityPercent: 100,
        allClaimsTraceable: true,
      },
      semanticAudit: {
        allClaimsSupported: true,
        checkedClaimCount: benchmarkCase.candidateClaims.length,
        unsupportedClaimCount: 0,
        contradictedClaimCount: 0,
        uncertainClaimCount: 0,
      },
      sourceExport: { includedVerifiedSourceCount: verifiedSources.length },
    };
    await writeFile(packetPath, JSON.stringify(packet, null, 2));

    const scored = spawnSync(process.execPath, [
      scoreScript,
      suitePath,
      benchmarkCase.id,
      packetPath,
      reviewPath,
    ], { encoding: "utf8" });
    assert.equal(scored.status, 0, scored.stderr);
    const report = JSON.parse(scored.stdout);
    assert.equal(report.metrics.structuralPass, true);
    assert.equal(report.metrics.sourceRecallPercent, 100);
    assert.equal(report.metrics.authorGroupAccuracyPercent, 100);
    assert.equal(report.metrics.expectedClaimsCovered, true);
    assert.equal(report.humanReview.supplied, true);
    assert.equal(report.metrics.goldLabelApproved, false);
    assert.equal(report.metrics.fullAccuracyPass, false,
      "a candidate suite case must not receive gold/full-accuracy status");
    assert.doesNotMatch(scored.stdout, /@review-fixture|Synthetic fixture source/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("benchmark scorer rejects an Agent Lab export for a different question", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mib-benchmark-mismatch-"));
  try {
    const suite = JSON.parse(await readFile(suitePath, "utf8"));
    const benchmarkCase = suite.cases[0];
    const packetPath = join(directory, "agent-export.json");
    await writeFile(packetPath, JSON.stringify({
      schemaVersion: 1,
      mode: "history",
      question: "A different question",
      coverage: [],
      verifiedSources: [],
      citationValidation: {},
      claimAudit: {},
    }));
    const scored = spawnSync(process.execPath, [
      scoreScript,
      suitePath,
      benchmarkCase.id,
      packetPath,
    ], { encoding: "utf8" });
    assert.notEqual(scored.status, 0);
    assert.match(scored.stderr, /does not exactly match/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
