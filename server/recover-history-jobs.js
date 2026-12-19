import { defineHandler } from "nitro";
import { getDatabase } from "../src/vercel-runtime.js";
import { processPendingHistoryJobFailureNotifications } from "../src/history-analysis-notifications.js";
import { recoverPendingHistoryAnalysisWorkflowStarts } from "../src/history-analysis-workflow.js";
import { acquireProcessingLock, releaseProcessingLock } from "../src/processing-lock.js";
import { processPendingChatMemories } from "../src/thematic-memory.js";
import { sendTelegramMessagePart } from "../src/telegram.js";
import { completeTelegramUpdate } from "../src/telegram-update-receipts.js";
import {
  listRecoverableTelegramUpdateTasks, getTelegramUpdateTask, claimTelegramUpdateTask,
  advanceTelegramUpdateDelivery, completeTelegramUpdateTask,
} from "../src/telegram-update-tasks.js";

async function recoverPendingTelegramDeliveries(db, env, { limit = 20 } = {}) {
  const updateIds = await listRecoverableTelegramUpdateTasks(db, limit);
  const result = { found: updateIds.length, claimed: 0, completed: 0, skippedBusy: 0, failed: 0 };

  for (const updateId of updateIds) {
    const lockToken = await acquireProcessingLock(db);
    if (!lockToken) {
      result.skippedBusy++;
      continue;
    }
    try {
      const existing = await getTelegramUpdateTask(db, updateId);
      if (!existing) continue;
      const claimToken = crypto.randomUUID();
      const claim = await claimTelegramUpdateTask(db, {
        updateId,
        chatId: existing.chat_id,
        token: claimToken,
      });
      if (!claim.claimed || !claim.resumeDelivery) continue;
      result.claimed++;

      const task = claim.task;
      const parts = Array.isArray(task.response_parts)
        ? task.response_parts
        : JSON.parse(String(task.response_parts || "[]"));
      for (let index = Number(task.next_part_index || 0); index < parts.length; index++) {
        const sent = await sendTelegramMessagePart(
          env,
          task.chat_id,
          parts[index],
          index === 0 ? task.reply_to_message_id : null,
          { persistHistory: Boolean(task.persist_history), updateId },
        );
        const advanced = await advanceTelegramUpdateDelivery(
          db, updateId, claimToken, index, sent.message_id,
        );
        if (!advanced) {
          throw new Error("Telegram accepted a recovered response part but its checkpoint was not saved");
        }
      }

      if (!await completeTelegramUpdateTask(db, updateId, claimToken)) {
        throw new Error("Could not complete recovered Telegram response task");
      }
      // The receipt may already be completed if the original webhook acknowledged
      // after its first accepted fragment. Task recovery is tracked independently.
      await completeTelegramUpdate(db, updateId);
      result.completed++;
    } catch (error) {
      result.failed++;
      console.error("[MIB] Telegram response recovery failed for update", updateId, error);
    } finally {
      await releaseProcessingLock(db, lockToken);
    }
  }
  return result;
}

export default defineHandler(async event => {
  const secret = process.env.CRON_SECRET;
  const authorization = event.req.headers.get("authorization");

  if (!secret || authorization !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const db = await getDatabase(process.env);
    const recovery = await recoverPendingHistoryAnalysisWorkflowStarts(db, { limit: 20 });
    const telegramDeliveries = await recoverPendingTelegramDeliveries(db, {
      ...process.env, DB: db,
    }, { limit: 20 });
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

    // Reuse the existing 30-minute recovery schedule as a durable retry
    // opportunity for thematic-memory work; no additional Vercel schedule.
    const thematicMemory = await processPendingChatMemories(
      { ...process.env, DB: db },
      { limit: 2 },
    );
    return Response.json({ ok: true, recovery, telegramDeliveries, notifications, thematicMemory });
  } catch (error) {
    console.error("[MIB] Scheduled history recovery failed:", error);
    return Response.json({ ok: false, error: "History recovery failed" }, { status: 500 });
  }
});
