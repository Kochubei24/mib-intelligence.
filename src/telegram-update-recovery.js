import { sendTelegramMessagePart } from "./telegram.js";
import { completeTelegramUpdate } from "./telegram-update-receipts.js";
import { acquireProcessingLock, releaseProcessingLock, renewProcessingLock } from "./processing-lock.js";
import {
  listRecoverableTelegramUpdateTasks, getTelegramUpdateTask, claimTelegramUpdateTask,
  completeTelegramUpdateTask, failExpiredTelegramUpdateTasks,
  deferTelegramUpdateTaskDelivery, hasActiveTelegramUpdateTaskLease,
} from "./telegram-update-tasks.js";

export async function recoverPendingTelegramDeliveries(db, env, {
  limit = 20, heartbeatIntervalMs = 60_000, deadlineAt = null,
} = {}) {
  // Expired execution-only tasks are never replayed: their side effects may be uncertain.
  // Terminalize them here as well as on request traffic so idle chats do not retain
  // abandoned processing rows forever.
  const abandonedExecutions = await failExpiredTelegramUpdateTasks(db);
  const updateIds = await listRecoverableTelegramUpdateTasks(db, limit);
  const result = { found: updateIds.length, abandonedExecutions, claimed: 0, completed: 0, skippedBusy: 0, failed: 0 };

  for (const updateId of updateIds) {
    if (deadlineAt != null && deadlineAt - Date.now() <= 1_000) break;
    const lockToken = await acquireProcessingLock(db, undefined, undefined, {
      allowPendingTelegramTasks: true,
    });
    if (!lockToken) {
      result.skippedBusy++;
      break;
    }
    let heartbeatTimer = null;
    let heartbeatInFlight = null;
    let lockLost = false;
    let claimToken = null;
    const heartbeatEveryMs = Math.max(1, Math.trunc(heartbeatIntervalMs) || 60_000);
    heartbeatTimer = setInterval(() => {
      if (heartbeatInFlight || lockLost) return;
      heartbeatInFlight = renewProcessingLock(db, lockToken)
        .then(renewed => {
          if (!renewed) {
            lockLost = true;
            console.error("[MIB] Telegram recovery lost ownership of the global processing lock");
          }
        })
        .catch(error => {
          // A transient database error is retried on the next heartbeat. A
          // confirmed ownership loss, unlike a transient error, stops new sends.
          console.error("[MIB] Could not renew Telegram recovery processing lock:", error);
        })
        .finally(() => { heartbeatInFlight = null; });
    }, heartbeatEveryMs);
    try {
      const existing = await getTelegramUpdateTask(db, updateId);
      if (!existing) continue;
      claimToken = crypto.randomUUID();
      const claim = await claimTelegramUpdateTask(db, {
        updateId,
        chatId: existing.chat_id,
        processingLockToken: lockToken,
        token: claimToken,
      });
      if (!claim.claimed || !claim.resumeDelivery) {
        if (claim.inProgress) {
          result.skippedBusy++;
          break;
        }
        continue;
      }
      result.claimed++;

      const task = claim.task;
      const parts = Array.isArray(task.response_parts)
        ? task.response_parts
        : JSON.parse(String(task.response_parts || "[]"));
      for (let index = Number(task.next_part_index || 0); index < parts.length; index++) {
        if (lockLost) throw new Error("Telegram recovery no longer owns the global processing lock");
        if (!await hasActiveTelegramUpdateTaskLease(db, updateId, claimToken)) {
          throw new Error("Telegram recovery no longer owns the update task lease");
        }
        const taskDeliveryMs = new Date(task.delivery_deadline_at).getTime() - Date.now();
        const routeRemainingMs = deadlineAt == null ? Number.POSITIVE_INFINITY : deadlineAt - Date.now();
        const remainingDeliveryMs = Math.min(taskDeliveryMs, routeRemainingMs, 30_000);
        if (!Number.isFinite(remainingDeliveryMs) || remainingDeliveryMs <= 0) {
          throw new Error("Telegram response delivery deadline expired");
        }
        await sendTelegramMessagePart(
          env,
          task.chat_id,
          parts[index],
          index === 0 ? task.reply_to_message_id : null,
          {
            persistHistory: Boolean(task.persist_history),
            updateId,
            telegramTaskDelivery: { updateId, token: claimToken, expectedPartIndex: index },
            timeoutMs: remainingDeliveryMs,
          },
        );
        if (lockLost && index + 1 < parts.length) {
          throw new Error("Telegram recovery lost the global processing lock after checkpointing a response part");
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
      if (claimToken) {
        const deferred = await deferTelegramUpdateTaskDelivery(
          db, updateId, claimToken, error, error?.retryAfterSeconds,
        ).catch(recordError => {
          console.error("[MIB] Could not persist Telegram delivery retry metadata:", recordError);
          return false;
        });
        if (!deferred) {
          console.error("[MIB] Telegram delivery failure could not be recorded under the current task lease");
        }
      }
      // Do not deliver a later request ahead of the oldest still-pending response.
      break;
    } finally {
      clearInterval(heartbeatTimer);
      if (heartbeatInFlight) await heartbeatInFlight;
      await releaseProcessingLock(db, lockToken);
    }
  }
  return result;
}
