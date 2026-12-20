import { defineHandler } from "nitro";
import { getDatabase } from "../src/vercel-runtime.js";
import { processPendingHistoryJobFailureNotifications } from "../src/history-analysis-notifications.js";
import { recoverPendingHistoryAnalysisWorkflowStarts } from "../src/history-analysis-workflow.js";
import { recoverPendingTelegramDeliveries } from "../src/telegram-update-recovery.js";
import { getKyivDateKey, isDailyLearningQuietWindow } from "../src/daily-learning-time.js";
import { startDailyLearningWorkflow } from "../src/daily-learning-workflow.js";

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
    if (isDailyLearningQuietWindow()) {
      // Fallback in case the dedicated 04:15 schedule was delayed or missed.
      // The daily workflow hook token makes this safe on every 15-minute tick.
      const dailyLearning = process.env.VERCEL_ENV === "production"
        ? await startDailyLearningWorkflow(db, getKyivDateKey())
        : { skipped: "non_production" };
      return Response.json({ ok: true, quietWindow: true, dailyLearning });
    }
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

    return Response.json({ ok: true, recovery, telegramDeliveries, notifications });
  } catch (error) {
    console.error("[MIB] Scheduled history recovery failed:", error);
    return Response.json({ ok: false, error: "History recovery failed" }, { status: 500 });
  }
});
