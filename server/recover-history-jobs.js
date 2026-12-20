import { defineHandler } from "nitro";
import { getDatabase } from "../src/vercel-runtime.js";
import { processPendingHistoryJobFailureNotifications } from "../src/history-analysis-notifications.js";
import { recoverPendingHistoryAnalysisWorkflowStarts } from "../src/history-analysis-workflow.js";
import { processPendingChatMemories } from "../src/thematic-memory.js";
import { processPendingParticipantProfiles } from "../src/personality-memory.js";
import { recoverPendingTelegramDeliveries } from "../src/telegram-update-recovery.js";

export default defineHandler(async event => {
  const secret = process.env.CRON_SECRET;
  const authorization = event.req.headers.get("authorization");

  if (!secret || authorization !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    // Start the shared budget before database connection setup so its latency
    // is included in the five-minute Vercel invocation limit.
    const deadlineAt = Date.now() + 240_000;
    const db = await getDatabase(process.env);
    const telegramDeliveries = await recoverPendingTelegramDeliveries(db, {
      ...process.env, DB: db,
    }, { limit: 2, deadlineAt });
    const recovery = await recoverPendingHistoryAnalysisWorkflowStarts(db, {
      limit: 1, deadlineAt, maxStartAttempts: 1, startTimeoutMs: 20_000,
    });
    // Failure notifications have their own row-level claims and retry leases.
    // They must never reserve or block the global conversational processing slot.
    const notifications = await processPendingHistoryJobFailureNotifications(db, process.env, {
      limit: 1, deadlineAt,
    });

    // Both memory queues share one bounded Gemini budget and the same
    // per-chat worker lease; no additional Vercel schedule is needed.
    const modelBudget = { calls: 0, maxCalls: 3, deadlineAt };
    const personalityMemory = await processPendingParticipantProfiles(
      { ...process.env, DB: db },
      { limit: 1, modelBudget },
    );
    const thematicMemory = await processPendingChatMemories(
      { ...process.env, DB: db },
      { limit: 1, maxBatches: 1, rebuildLimit: 2, modelBudget },
    );
    return Response.json({
      ok: true, recovery, telegramDeliveries, notifications, personalityMemory, thematicMemory,
    });
  } catch (error) {
    console.error("[MIB] Scheduled history recovery failed:", error);
    return Response.json({ ok: false, error: "History recovery failed" }, { status: 500 });
  }
});
