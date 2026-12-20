import { defineHandler } from "nitro";
import { getDatabase } from "../src/vercel-runtime.js";
import { pruneExpiredHistoryAnalysisJobs } from "../src/history-analysis-jobs.js";
import { pruneIgnoredTelegramUpdates } from "../src/telegram-update-receipts.js";
import { pruneTelegramUpdateTasks } from "../src/telegram-update-tasks.js";
import { pruneMibOperationEvents } from "../src/operation-events.js";
import { pruneControlSessions } from "../src/control-session-store.js";

export default defineHandler(async event => {
  const secret = process.env.CRON_SECRET;
  const authorization = event.req.headers.get("authorization");

  if (!secret || authorization !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const db = await getDatabase(process.env);
    const cleanup = await pruneExpiredHistoryAnalysisJobs(db);
    const telegramUpdateTasksPruned = await pruneTelegramUpdateTasks(db);
    const telegramUpdateReceiptsPruned = await pruneIgnoredTelegramUpdates(db);
    const operationEventsPruned = await pruneMibOperationEvents(db);
    const controlSessionsPruned = await pruneControlSessions(db);
    return Response.json({ ok: true, cleanup, telegramUpdateTasksPruned, telegramUpdateReceiptsPruned, operationEventsPruned, controlSessionsPruned });
  } catch (error) {
    console.error("[MIB] Scheduled history maintenance failed:", error);
    return Response.json({ ok: false, error: "History maintenance failed" }, { status: 500 });
  }
});
