import { defineHandler } from "nitro";
import { getDatabase } from "../src/vercel-runtime.js";
import { processPendingHistoryJobFailureNotifications } from "../src/history-analysis-notifications.js";
import { recoverPendingHistoryAnalysisWorkflowStarts } from "../src/history-analysis-workflow.js";
import { acquireProcessingLock, releaseProcessingLock } from "../src/processing-lock.js";

export default defineHandler(async event => {
  const secret = process.env.CRON_SECRET;
  const authorization = event.req.headers.get("authorization");

  if (!secret || authorization !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const db = await getDatabase(process.env);
    const recovery = await recoverPendingHistoryAnalysisWorkflowStarts(db, { limit: 20 });
    let notifications = { claimed: 0, sent: 0, failed: 0, skippedBusy: true };
    const notificationLock = await acquireProcessingLock(db);
    if (notificationLock) {
      try {
        notifications = await processPendingHistoryJobFailureNotifications(db, process.env, {
          limit: 20,
        });
      } finally {
        await releaseProcessingLock(db, notificationLock);
      }
    }
    return Response.json({ ok: true, recovery, notifications });
  } catch (error) {
    console.error("[MIB] Scheduled history recovery failed:", error);
    return Response.json({ ok: false, error: "History recovery failed" }, { status: 500 });
  }
});
