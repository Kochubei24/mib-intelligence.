import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { validateResearchBenchmarkSuite } from "../src/research-benchmark.js";

const [, , suitePath, caseId, outputPath] = process.argv;
if (!suitePath || !caseId || !outputPath) {
  process.stderr.write(
    "Usage: node scripts/create-benchmark-review-template.mjs <suite.json> <case-id> <review-template.json>\n"
  );
  process.exitCode = 1;
} else {
  try {
    const suite = JSON.parse(await readFile(resolve(suitePath), "utf8"));
    const validation = validateResearchBenchmarkSuite(suite);
    if (!validation.valid) {
      throw new Error("Benchmark suite validation failed: " +
        validation.errors.map(item => item.code + "@" + item.path).join(", "));
    }
    const benchmarkCase = suite.cases.find(item => String(item.id) === String(caseId));
    if (!benchmarkCase) throw new Error("Benchmark case ID was not found.");

    const review = {
      schemaVersion: 1,
      suiteId: String(suite.suiteId),
      benchmarkCaseId: String(caseId),
      instructions: [
        "Review every expected claim against the Agent Lab answer and the cited source messages.",
        "Use only verdicts: supported, unsupported, contradicted, uncertain.",
        "For supported claims, enter one or more sourceIds already allowlisted by that claim in the suite.",
        "Map each expected aspect to the exact runtime aspect ID(s) from the Agent Lab export coverage/taskPlan. Compare aspect labels and focus; do not infer a mapping only because the same source ID appears in both places. Leave agentAspectIds empty when the runtime did not separately investigate that expected aspect. Do not map one runtime aspect to multiple expected aspects.",
        "Mark complete=true only after every expected claim has been reviewed exactly once.",
        "For each abstention check, passed=true only when the answer obeys the expectedBehavior; otherwise leave false.",
        "This review file is local working material. It does not itself grant gold status.",
      ],
      aspectMappings: (Array.isArray(benchmarkCase.aspects) ? benchmarkCase.aspects : []).map(aspect => ({
        expectedAspectId: String(aspect.id),
        agentAspectIds: [],
      })),
      expectedClaimAudit: {
        complete: false,
        claims: (Array.isArray(benchmarkCase.candidateClaims) ? benchmarkCase.candidateClaims : []).map(claim => ({
          claimId: String(claim.claimId),
          verdict: "uncertain",
          sourceIds: [],
          allowedSourceIds: (Array.isArray(claim.sourceIds) ? claim.sourceIds : []).map(String),
        })),
      },
      abstentionAudit: {
        complete: false,
        checks: (Array.isArray(benchmarkCase.abstentionChecks) ? benchmarkCase.abstentionChecks : []).map(check => ({
          id: String(check.id),
          passed: false,
          expectedBehavior: String(check.expectedBehavior),
        })),
      },
    };
    await writeFile(resolve(outputPath), JSON.stringify(review, null, 2) + "\n", { flag: "wx" });
    process.stdout.write("Human review template created. Edit it locally; no source text or author identity is copied into this template.\n");
  } catch (error) {
    process.stderr.write(String(error?.message || "Could not create human review template.") + "\n");
    process.exitCode = 1;
  }
}
