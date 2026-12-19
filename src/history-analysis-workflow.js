import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import {
  historyAnalysisWorkflowHookToken,
  recordHistoryAnalysisWorkflowRun,
} from "./history-analysis-jobs.js";
import { runHistoryAnalysisWorkflow } from "../workflows/history-analysis.js";

export async function startHistoryAnalysisWorkflow(db, jobId) {
  const token = historyAnalysisWorkflowHookToken(jobId);
  let lastError;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      let runId;
      let duplicate = false;
      try {
        const run = await start(runHistoryAnalysisWorkflow, [jobId], {
          runtime: "quickjs",
          experimental_retention: 0,
          experimental_hook: { token },
          experimental_minRetention: "2 days",
        });
        runId = run.runId;
      } catch (error) {
        if (!HookConflictError.is(error)) throw error;
        runId = error.conflictingRunId;
        duplicate = true;
      }

      if (!runId) throw new Error("Workflow start did not return an owning run ID");
      await recordHistoryAnalysisWorkflowRun(db, jobId, runId);
      return { runId, started: !duplicate, duplicate };
    } catch (error) {
      lastError = error;
      if (attempt === 2) break;
      await new Promise(resolve => setTimeout(resolve, 250 * (2 ** attempt)));
    }
  }

  throw lastError;
}

export async function recoverPendingHistoryAnalysisWorkflowStarts(db, { limit = 20 } = {}) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
  const candidates = await db.prepare(
    "SELECT id FROM history_analysis_jobs " +
    "WHERE status IN ('queued', 'running') AND workflow_run_id IS NULL " +
    "AND updated_at >= NOW() - INTERVAL '1 day' " +
    "ORDER BY created_at ASC, id ASC LIMIT ?"
  ).bind(safeLimit).all();

  let recovered = 0;
  let failed = 0;
  for (const row of candidates.results || []) {
    try {
      await startHistoryAnalysisWorkflow(db, row.id);
      recovered++;
    } catch (error) {
      failed++;
      console.error("[MIB] Could not recover pending history Workflow start:", {
        jobId: row.id,
        message: String(error?.message || error).slice(0, 300),
      });
    }
  }

  return { checked: candidates.results?.length || 0, recovered, failed };
}
