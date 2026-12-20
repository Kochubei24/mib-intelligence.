import { sleep } from "workflow";
import {
  beginDailyLearningRunStep,
  finalizeDailyLearningRunStep,
  getNextDailyLearningWorkStep,
  processDailyLearningWorkStep,
} from "./daily-learning-steps.js";

export async function runDailyLearningWorkflow(learningDate, startAt, deadlineAt) {
  "use workflow";

  await sleep(new Date(Number(startAt)));
  const prepared = await beginDailyLearningRunStep(
    learningDate,
    Number(startAt),
    Number(deadlineAt),
  );
  if (!prepared.started) return prepared;

  let outcome = "completed";
  let reason = null;
  try {
    while (true) {
      const next = await getNextDailyLearningWorkStep(learningDate);
      if (next.done) break;
      if (next.deadlineReached) {
        outcome = "partial";
        reason = "one_hour_window_expired";
        break;
      }

      const result = await processDailyLearningWorkStep(
        learningDate,
        next.chatId,
        next.stage,
        Number(deadlineAt),
      );
      if (result.deadlineReached) {
        outcome = "partial";
        reason = "one_hour_window_expired";
        break;
      }
      if (result.failed) {
        outcome = "partial";
        reason = result.reason || "memory_processing_failed";
        break;
      }

      // Durable pacing: no additional compute is consumed while waiting.
      await sleep("5s");
    }
  } catch (error) {
    outcome = "partial";
    reason = "workflow_step_failed";
    console.error("[MIB] Daily learning Workflow stopped:", {
      learningDate,
      message: String(error?.message || error).slice(0, 240),
    });
  }

  return finalizeDailyLearningRunStep(learningDate, outcome, reason);
}
