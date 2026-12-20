import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import { claimHistoryJobProcessingLock, getActiveHistoryJobProcessingIdentity, renewHistoryJobProcessingLock } from "./processing-lock.js";
import {
  historyAnalysisWorkflowHookToken,
  recordHistoryAnalysisWorkflowRun,
  scheduleHistoryAnalysisWorkflowStartRetry,
} from "./history-analysis-jobs.js";
import { runHistoryAnalysisWorkflow } from "../workflows/history-analysis.js";

export async function startHistoryAnalysisWorkflow(db, jobId, identity = null, options = {}) {
  const owner = identity || await db.prepare(
    "SELECT processing_lock_token AS token, execution_generation AS generation " +
    "FROM history_analysis_jobs WHERE id = ?"
  ).bind(jobId).first();
  if (!owner?.token || !Number.isSafeInteger(Number(owner.generation)) || Number(owner.generation) < 1) {
    throw new Error("History Workflow cannot start without an immutable execution identity");
  }
  const executionToken = owner.token;
  const executionGeneration = Number(owner.generation);
  const token = historyAnalysisWorkflowHookToken(jobId, executionGeneration);
  // The webhook's generic lock TTL is intentionally conservative. Once the
  // durable /ask job exists, cap that initial lease at its absolute processing
  // deadline before attempting to start the Workflow.
  await renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
  let lastError;
  const maxAttempts = Math.max(1, Math.min(3, Math.trunc(Number(options.maxAttempts)) || 3));

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      let runId;
      let duplicate = false;
      try {
        // The hook token is deterministic for this job generation. If this
        // local timeout wins but the SDK later accepts the start request,
        // the next recovery receives HookConflictError and reuses that run ID.
        const startPromise = start(runHistoryAnalysisWorkflow, [jobId, executionToken, executionGeneration], {
          runtime: "quickjs",
          experimental_retention: 0,
          experimental_hook: { token },
          experimental_minRetention: "2 days",
        });
        const remainingMs = options.deadlineAt == null
          ? Number.POSITIVE_INFINITY
          : Number(options.deadlineAt) - Date.now();
        const timeoutMs = Math.max(1, Math.min(
          Number(options.startTimeoutMs) > 0 ? Number(options.startTimeoutMs) : 20_000,
          remainingMs,
        ));
        let timeoutHandle;
        let run;
        try {
          run = await Promise.race([
            startPromise,
            new Promise((_, reject) => {
              timeoutHandle = setTimeout(() => reject(new Error("Workflow start request timed out")), timeoutMs);
            }),
          ]);
        } finally {
          clearTimeout(timeoutHandle);
        }
        runId = run.runId;
      } catch (error) {
        if (!HookConflictError.is(error)) throw error;
        runId = error.conflictingRunId;
        duplicate = true;
      }

      if (!runId) throw new Error("Workflow start did not return an owning run ID");
      const recorded = await recordHistoryAnalysisWorkflowRun(
        db, jobId, runId, executionToken, executionGeneration,
      );
      if (!recorded) throw new Error("History Workflow ownership changed before its run ID was recorded");
      return { runId, started: !duplicate, duplicate, executionToken, executionGeneration };
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= maxAttempts) break;
      await new Promise(resolve => setTimeout(resolve, 250 * (2 ** attempt)));
    }
  }

  // Keep the same generation and hook token across uncertain starts. Telegram
  // webhook redelivery and scheduled recovery can then discover a late-accepted run.
  try {
    await scheduleHistoryAnalysisWorkflowStartRetry(
      db, jobId, executionToken, executionGeneration,
    );
  } catch (retryError) {
    console.error("[MIB] Could not schedule history Workflow start retry:", {
      jobId,
      message: String(retryError?.message || retryError).slice(0, 300),
    });
  }
  throw lastError;
}

export async function recoverPendingHistoryAnalysisWorkflowStarts(db, {
  limit = 20, deadlineAt = null, maxStartAttempts = 3, startTimeoutMs = 20_000,
} = {}) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));

  // Recovery must never resurrect work whose immutable processing or delivery
  // deadline has elapsed. Release its global slot atomically with terminalization.
  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    await tx.prepare(
      "WITH expired AS MATERIALIZED (" +
      "SELECT id, processing_lock_token, status FROM history_analysis_jobs " +
      "WHERE (status IN ('queued', 'running') AND processing_deadline_at <= NOW()) " +
      "OR (status IN ('completed', 'sending') AND delivery_deadline_at <= NOW()) FOR UPDATE), " +
      "released AS (" +
      "DELETE FROM mib_processing_lock WHERE id = 1 AND token IN " +
      "(SELECT processing_lock_token FROM expired WHERE processing_lock_token IS NOT NULL) RETURNING token) " +
      "UPDATE history_analysis_jobs AS job SET status = 'failed', " +
      "error_code = CASE WHEN expired.status IN ('completed', 'sending') THEN 'delivery_deadline_exceeded' ELSE 'processing_deadline_exceeded' END, " +
      "result_text = NULL, question = '', send_claimed_at = NULL, processing_lock_token = NULL, updated_at = NOW() " +
      "FROM expired WHERE job.id = expired.id"
    ).run();
  });
  const candidates = await db.prepare(
    "SELECT id FROM history_analysis_jobs " +
    "WHERE status IN ('queued', 'running', 'completed', 'sending') " +
    "AND updated_at >= NOW() - INTERVAL '1 day' " +
    "AND ((status IN ('queued', 'running') AND processing_deadline_at > NOW()) OR " +
    "(status IN ('completed', 'sending') AND delivery_deadline_at > NOW())) " +
    "AND ((workflow_run_id IS NULL AND workflow_start_next_attempt_at <= NOW()) " +
    "OR (workflow_run_id IS NOT NULL AND NOT EXISTS (" +
    "SELECT 1 FROM mib_processing_lock AS active_lock WHERE active_lock.id = 1 " +
    "AND active_lock.token = history_analysis_jobs.processing_lock_token " +
    "AND active_lock.lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint))) " +
    "ORDER BY workflow_start_next_attempt_at ASC, created_at ASC, id ASC LIMIT ?"
  ).bind(safeLimit).all();

  let recovered = 0;
  let failed = 0;
  let skippedBusy = 0;
  for (const row of candidates.results || []) {
    if (deadlineAt != null && deadlineAt - Date.now() <= 1_000) break;
    let claimed;
    try {
      // An uncertain SDK start may still be running under this exact identity.
      // Retry it with the same hook token while its lease is active; only rotate
      // the generation after that lease has expired.
      claimed = await getActiveHistoryJobProcessingIdentity(db, row.id);
      if (!claimed) claimed = await claimHistoryJobProcessingLock(db, row.id);
      if (!claimed) {
        skippedBusy++;
        continue;
      }
    } catch {
      skippedBusy++;
      continue;
    }
    try {
      await startHistoryAnalysisWorkflow(db, row.id, claimed, {
        maxAttempts: maxStartAttempts, startTimeoutMs, deadlineAt,
      });
      recovered++;
    } catch (error) {
      failed++;
      console.error("[MIB] Could not recover pending history Workflow start:", {
        jobId: row.id,
        message: String(error?.message || error).slice(0, 300),
      });
    }
  }

  return { checked: candidates.results?.length || 0, recovered, failed, skippedBusy };
}
