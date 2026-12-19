import { defineHandler } from "nitro";
import { getDatabase } from "../src/vercel-runtime.js";
import { pruneExpiredHistoryAnalysisJobs } from "../src/history-analysis-jobs.js";
import { processPendingHistoryJobFailureNotifications } from "../src/history-analysis-notifications.js";
import { recoverPendingHistoryAnalysisWorkflowStarts } from "../src/history-analysis-workflow.js";

export default defineHandler(async event => {
  const secret = process.env.CRON_SECRET;
  const authorization = event.req.headers.get("authorization");

  if (!secret || authorization !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const db = await getDatabase(process.env);
    const recovery = await recoverPendingHistoryAnalysisWorkflowStarts(db, { limit: 20 });
    const notifications = await processPendingHistoryJobFailureNotifications(db, process.env, {
      limit: 20,
    });
    const cleanup = await pruneExpiredHistoryAnalysisJobs(db);
    return Response.json({ ok: true, recovery, notifications, cleanup });
  } catch (error) {
    console.error("[MIB] Scheduled history maintenance failed:", error);
    return Response.json({ ok: false, error: "History maintenance failed" }, { status: 500 });
  }
});
