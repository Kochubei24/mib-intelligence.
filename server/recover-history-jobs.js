import { defineHandler } from "nitro";
import { getDatabase } from "../src/vercel-runtime.js";
import { processPendingHistoryJobFailureNotifications } from "../src/history-analysis-notifications.js";
import { recoverPendingHistoryAnalysisWorkflowStarts } from "../src/history-analysis-workflow.js";
import { processPendingChatMemories } from "../src/thematic-memory.js";
import { recoverPendingTelegramDeliveries } from "../src/telegram-update-recovery.js";

export default defineHandler(async event => {
  const secret = process.env.CRON_SECRET;
  const authorization = event.req.headers.get("authorization");

  if (!secret || authorization !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const db = await getDatabase(process.env);
    const telegramDeliveries = await recoverPendingTelegramDeliveries(db, {
      ...process.env, DB: db,
    }, { limit: 3 });
    const recovery = await recoverPendingHistoryAnalysisWorkflowStarts(db, { limit: 2 });
    // Failure notifications have their own row-level claims and retry leases.
    // They must never reserve or block the global conversational processing slot.
    const notifications = await processPendingHistoryJobFailureNotifications(db, process.env, {
      limit: 2,
    });

    // Reuse the existing 15-minute recovery schedule as a durable retry
    // opportunity for thematic-memory work; no additional Vercel schedule.
    const thematicMemory = await processPendingChatMemories(
      { ...process.env, DB: db },
      { limit: 1, maxBatches: 1, rebuildLimit: 2 },
    );
    return Response.json({ ok: true, recovery, telegramDeliveries, notifications, thematicMemory });
  } catch (error) {
    console.error("[MIB] Scheduled history recovery failed:", error);
    return Response.json({ ok: false, error: "History recovery failed" }, { status: 500 });
  }
});
