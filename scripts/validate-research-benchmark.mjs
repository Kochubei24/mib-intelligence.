import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateResearchBenchmarkSuite } from "../src/research-benchmark.js";

const manifestUrl = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2]))
  : new URL("../benchmarks/arc2-candidate-suite.json", import.meta.url);

let report;
try {
  const suite = JSON.parse(await readFile(manifestUrl, "utf8"));
  report = validateResearchBenchmarkSuite(suite);
} catch {
  report = {
    valid: false,
    errors: [{ code: "manifest_read_or_parse_failed", path: "manifest" }],
  };
}

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.valid) process.exitCode = 1;
