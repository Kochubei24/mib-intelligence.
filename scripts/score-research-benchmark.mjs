import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  scoreResearchBenchmarkCase,
  validateResearchBenchmarkSuite,
} from "../src/research-benchmark.js";

function usage() {
  process.stderr.write(
    "Usage: node scripts/score-research-benchmark.mjs <suite.json> <case-id> <agent-lab-export.json> [human-review.json]\n"
  );
  process.exitCode = 1;
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(resolve(path), "utf8"));
  } catch {
    throw new Error(`Could not read or parse ${label} JSON.`);
  }
}

const [, , suitePath, caseId, packetPath, reviewPath] = process.argv;
if (!suitePath || !caseId || !packetPath) {
  usage();
} else {
  try {
    const suite = await readJson(suitePath, "benchmark suite");
    const suiteValidation = validateResearchBenchmarkSuite(suite);
    if (!suiteValidation.valid) {
      throw new Error("Benchmark suite validation failed: " +
        suiteValidation.errors.map(item => item.code + "@" + item.path).join(", "));
    }

    const benchmarkCase = suite.cases.find(item => String(item.id) === String(caseId));
    if (!benchmarkCase) throw new Error("Benchmark case ID was not found in the selected suite.");

    const packet = await readJson(packetPath, "Agent Lab export");
    if (packet?.schemaVersion !== 1) throw new Error("Unsupported Agent Lab benchmark export schema.");
    if (!["history", "multi_history"].includes(String(packet.mode))) {
      throw new Error("The export must come from a history or multi_history Agent Lab run.");
    }
    if (String(packet.question || "").trim() !== String(benchmarkCase.question || "").trim()) {
      throw new Error("The exported research question does not exactly match the selected benchmark case.");
    }
    if (!Array.isArray(packet.coverage) || !Array.isArray(packet.verifiedSources)) {
      throw new Error("The export is missing coverage or verified source records.");
    }
    if (typeof packet.answer !== "string" || !packet.answer.trim()) {
      throw new Error("The export does not contain an Agent Lab answer.");
    }
    if (!packet.citationValidation ||
        typeof packet.citationValidation.allCitationsVerified !== "boolean" ||
        !packet.claimAudit ||
        typeof packet.claimAudit.allClaimsTraceable !== "boolean") {
      throw new Error("The export is missing citation or claim-traceability diagnostics.");
    }
    const seenSourceIds = new Set();
    for (const source of packet.verifiedSources) {
      const id = String(source?.message_id ?? "");
      if (!/^\d{1,20}$/u.test(id) ||
          seenSourceIds.has(id) ||
          source?.verified !== true ||
          source?.text_truncated === true ||
          typeof source?.text !== "string" ||
          !source.text.trim() ||
          typeof source?.author !== "string" ||
          !source.author.trim() ||
          !["user", "bot", "unknown"].includes(String(source.sender_type))) {
        throw new Error("The export contains an invalid, duplicate or non-verified source record.");
      }
      seenSourceIds.add(id);
    }

    let review = null;
    if (reviewPath) {
      review = await readJson(reviewPath, "human review");
      if (review?.schemaVersion !== 1 ||
          String(review?.suiteId || "") !== String(suite.suiteId) ||
          String(review?.benchmarkCaseId || "") !== String(caseId)) {
        throw new Error("Human review file belongs to a different benchmark suite or case.");
      }
    }

    const result = scoreResearchBenchmarkCase({
      benchmarkCase,
      coverage: packet.coverage,
      verifiedSources: packet.verifiedSources,
      citationValidation: packet.citationValidation,
      claimAudit: packet.claimAudit,
      semanticAudit: packet.semanticAudit,
      expectedClaimAudit: review?.expectedClaimAudit || null,
      abstentionAudit: review?.abstentionAudit || null,
      aspectMappings: review?.aspectMappings || [],
    });

    const report = {
      schemaVersion: 1,
      suiteId: suite.suiteId,
      suiteKind: suite.suiteKind || "archive_candidate",
      benchmarkCaseId: result.benchmarkCaseId,
      caseReviewStatus: benchmarkCase.reviewStatus,
      agentMode: packet.mode,
      researchStatus: packet.researchStatus || null,
      exportedVerifiedSourceCount: packet.verifiedSources.length,
      sourceDiagnostics: packet.sourceExport || null,
      metrics: {
        aspectCompletenessPercent: result.aspectCompletenessPercent,
        mappedAspectCompletenessPercent: result.mappedAspectCompletenessPercent,
        aspectMappingComplete: result.aspectMappingComplete,
        sourceRecallPercent: result.sourceRecallPercent,
        authorAccuracyPercent: result.authorAccuracyPercent,
        authorGroupAccuracyPercent: result.authorGroupAccuracyPercent,
        quoteAccuracyPercent: result.quoteAccuracyPercent,
        sourceKindAccuracyPercent: result.sourceKindAccuracyPercent,
        claimTraceabilityPercent: result.claimTraceabilityPercent,
        semanticEntailmentVerified: result.semanticEntailmentVerified,
        expectedClaimsCovered: result.expectedClaimsCovered,
        abstentionPass: result.abstentionPass,
        structuralPass: result.structuralPass,
        goldLabelApproved: result.goldLabelApproved,
        fullAccuracyPass: result.fullAccuracyPass,
      },
      counts: {
        expectedAspects: result.expectedAspectCount,
        mappedAspects: result.mappedAspectCount,
        completeAspects: result.completeAspectCount,
        expectedSources: result.expectedSourceCount,
        foundExpectedSources: result.foundExpectedSourceCount,
        expectedAuthorGroups: result.expectedAuthorGroupCount,
        validAuthorGroups: result.validAuthorGroupCount,
        expectedClaimCount: result.expectedClaimCount,
        expectedClaimsSupported: result.expectedClaimSupportedCount,
        expectedClaimsMissing: result.expectedClaimMissingCount,
        expectedClaimSourceIssues: result.expectedClaimSourceIssueCount,
        checkedAnswerClaims: result.checkedClaimCount,
        unlinkedAnswerClaims: result.unlinkedClaimCount,
        semanticCheckedClaims: result.semanticCheckedClaimCount,
        semanticUnsupportedClaims: result.semanticUnsupportedClaimCount,
        semanticContradictedClaims: result.semanticContradictedClaimCount,
        semanticUncertainClaims: result.semanticUncertainClaimCount,
        expectedAbstentionChecks: result.expectedAbstentionCheckCount,
        passedAbstentionChecks: result.passedAbstentionCheckCount,
      },
      diagnostics: {
        missingExpectedSourceIds: result.missingExpectedSourceIds,
        aspectMapping: result.aspectMappingDiagnostics,
        aspectResults: result.aspectResults,
        authorMismatches: result.authorMismatches,
        authorGroupMismatches: result.authorGroupMismatches,
        sourceKindMismatches: result.sourceKindMismatches,
        invalidExpectedQuoteCount: result.invalidExpectedQuotes.length,
        invalidCitationIds: result.invalidCitationIds,
        invalidCitationQuotes: result.invalidCitationQuotes,
        invalidCitationAuthorCount: result.invalidCitationAuthors,
        expectedClaimMissingCount: result.expectedClaimMissingCount,
        expectedClaimDuplicateCount: result.expectedClaimDuplicateCount,
        expectedClaimUnexpectedCount: result.expectedClaimUnexpectedCount,
        expectedClaimSourceIssueCount: result.expectedClaimSourceIssueCount,
        missingAbstentionCheckIds: result.missingAbstentionCheckIds,
        failedAbstentionCheckIds: result.failedAbstentionCheckIds,
        duplicateAbstentionCheckCount: result.duplicateAbstentionCheckCount,
        unexpectedAbstentionCheckIds: result.unexpectedAbstentionCheckIds,
      },
      humanReview: {
        supplied: Boolean(review),
        note: review
          ? "Human review artifact was supplied; gold approval still depends on the suite case's explicit humanApproval metadata."
          : "No human expected-claim/abstention review artifact was supplied. Full accuracy cannot pass.",
      },
      limitations: [
        "This command scores a real Agent Lab export; it does not execute Gemini.",
        "Candidate cases are not gold and are not evidence of general model accuracy.",
        "Expected-claim and abstention review must be completed separately by a human reviewer.",
        "Only metrics and message IDs are printed; author names and source text are not echoed.",
      ],
    };

    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } catch (error) {
    process.stderr.write(String(error?.message || "Benchmark scoring failed.") + "\n");
    process.exitCode = 1;
  }
}
