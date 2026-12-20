import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import { getDailyLearningWindow } from "./daily-learning-time.js";
import { runDailyLearningWorkflow } from "../workflows/daily-learning.js";

export function dailyLearningWorkflowHookToken(learningDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(learningDate))) {
    throw new TypeError("Daily learning date must use YYYY-MM-DD");
  }
  return "mib-daily-learning:" + learningDate;
}

export async function startDailyLearningWorkflow(db, learningDate, options = {}) {
  const date = String(learningDate || "");
  const window = getDailyLearningWindow(date);

  await db.prepare(
    "INSERT INTO daily_learning_runs (learning_date, status, deadline_at, updated_at) " +
    "VALUES (?::date, 'scheduled', ?, NOW()) ON CONFLICT(learning_date) DO NOTHING"
  ).bind(date, new Date(window.endAt)).run();

  const existing = await db.prepare(
    "SELECT workflow_run_id, status FROM daily_learning_runs WHERE learning_date = ?::date"
  ).bind(date).first();
  if (!existing) throw new Error("Daily learning run could not be registered");

  if (["completed", "partial", "missed"].includes(existing.status)) {
    return {
      started: false,
      terminal: true,
      status: existing.status,
      runId: existing.workflow_run_id || null,
    };
  }
  if (existing.workflow_run_id) {
    return {
      started: false,
      duplicate: true,
      status: existing.status,
      runId: existing.workflow_run_id,
    };
  }

  const startWorkflow = options.startWorkflow || start;
  let runId;
  let duplicate = false;
  try {
    const run = await startWorkflow(
      runDailyLearningWorkflow,
      [date, window.startAt, window.endAt],
      {
        runtime: "quickjs",
        experimental_retention: 0,
        experimental_hook: { token: dailyLearningWorkflowHookToken(date) },
        experimental_minRetention: "2 days",
      },
    );
    runId = run?.runId;
  } catch (error) {
    if (!HookConflictError.is(error)) throw error;
    runId = error.conflictingRunId;
    duplicate = true;
  }

  if (!runId) throw new Error("Daily learning Workflow start did not return a run ID");
  await db.prepare(
    "UPDATE daily_learning_runs SET workflow_run_id = COALESCE(workflow_run_id, ?), updated_at = NOW() " +
    "WHERE learning_date = ?::date"
  ).bind(String(runId), date).run();

  return { started: !duplicate, duplicate, status: "scheduled", runId: String(runId) };
}
