import { getCommandReply } from "./command-replies.js";
import { sendTelegramMessage } from "./telegram.js";
import { reportCreatorDiagnostic } from "./creator-diagnostics.js";

async function failureMessage(db, errorCode) {
  // A failed background analysis is a Creator-only technical diagnostic.
  // Do not publish failure details or technical status in the originating group.
  if (errorCode !== "source_history_changed") return null;
  return getCommandReply(db, "history_failure_source_changed");
}

export async function processPendingHistoryJobFailureNotifications(db, env = process.env, {
  limit = 20,
  jobId = null,
  deadlineAt = null,
} = {}) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
  if (deadlineAt != null && deadlineAt - Date.now() <= 1_000) {
    return { claimed: 0, sent: 0, failed: 0, skipped: "deadline" };
  }
  const claimed = await db.transaction(async tx => {
    const filter = jobId ? "AND n.job_id = ?" : "";
    return tx.prepare(
      "WITH due AS (" +
      "SELECT n.job_id FROM history_analysis_job_notifications n " +
      "JOIN history_analysis_jobs j ON j.id = n.job_id " +
      "WHERE j.status = 'failed' AND (" +
      "(n.status = 'pending' AND n.next_attempt_at <= NOW()) OR " +
      "(n.status = 'sending' AND n.claimed_at < NOW() - INTERVAL '10 minutes')" +
      ") " + filter +
      " ORDER BY n.next_attempt_at ASC, n.created_at ASC LIMIT ? " +
      "FOR UPDATE OF n SKIP LOCKED" +
      ") " +
      "UPDATE history_analysis_job_notifications n SET status = 'sending', " +
      "attempts = n.attempts + 1, claimed_at = date_trunc('milliseconds', NOW()), updated_at = NOW() " +
      "FROM due, history_analysis_jobs j " +
      "WHERE n.job_id = due.job_id AND j.id = n.job_id " +
      "RETURNING n.job_id, n.attempts, n.claimed_at, n.telegram_message_id, n.last_error AS diagnostic_details, " +
      "j.chat_id, j.request_message_id, j.requester_user_id, j.telegram_update_id, j.error_code"
    ).bind(...(jobId ? [jobId, safeLimit] : [safeLimit])).all();
  });

  let sent = 0;
  let failed = 0;
  for (const notification of claimed.results || []) {
    if (deadlineAt != null && deadlineAt - Date.now() <= 1_000) break;
    try {
      if (notification.telegram_message_id == null) {
        const delivery = {
          jobId: notification.job_id,
          claimedAt: notification.claimed_at,
        };
        const message = await failureMessage(db, notification.error_code);
        if (message) {
          const delivered = await sendTelegramMessage(
            { ...env, DB: db },
            notification.chat_id,
            message,
            notification.request_message_id,
            {
              historyFailureNotificationDelivery: delivery,
              timeoutMs: deadlineAt == null ? 30_000 : Math.max(1, Math.min(30_000, deadlineAt - Date.now())),
            },
          );
          if (delivered?.message_id == null) {
            throw new Error("Telegram did not return the delivered notification message ID");
          }
        } else {
          let failure = null;
          try {
            failure = notification.diagnostic_details
              ? JSON.parse(String(notification.diagnostic_details))
              : null;
          } catch {
            failure = null;
          }
          failure ||= {
            name: "HistoryAnalysisError",
            code: notification.error_code || "workflow_failed",
            message: "Background history analysis failed (" + String(notification.error_code || "unknown") + ")",
          };
          const diagnostic = await reportCreatorDiagnostic(
            { ...env, DB: db },
            failure,
            {
              stage: "history-analysis-workflow",
              chatId: notification.chat_id,
              chatType: Number(notification.chat_id) < 0 ? "supergroup" : "private",
              requesterUserId: notification.requester_user_id,
              messageId: notification.request_message_id,
              updateId: notification.telegram_update_id,
              historyFailureNotificationDelivery: delivery,
            },
          );
          if (!diagnostic.delivered) {
            throw new Error("Creator-only history failure diagnostic could not be delivered");
          }
        }
      }

      const completed = await db.transaction(async tx => {
        const owned = await tx.prepare(
          "UPDATE history_analysis_job_notifications SET status = 'sent', sent_at = NOW(), " +
          "claimed_at = NULL, last_error = NULL, updated_at = NOW() " +
          "WHERE job_id = ? AND status = 'sending' AND claimed_at = ? RETURNING job_id"
        ).bind(notification.job_id, notification.claimed_at).first();
        if (!owned?.job_id) return false;
        await tx.prepare(
          "UPDATE history_analysis_jobs SET error_code = " +
          "CASE WHEN RIGHT(error_code, 9) = '_notified' THEN error_code " +
          "ELSE COALESCE(error_code, 'workflow_failed') || '_notified' END, updated_at = NOW() " +
          "WHERE id = ? AND status = 'failed'"
        ).bind(notification.job_id).run();
        await tx.prepare(
          "DELETE FROM history_analysis_job_messages WHERE job_id = ?"
        ).bind(notification.job_id).run();
        return true;
      });
      if (completed) sent++;
      else failed++;
    } catch (error) {
      const delayMinutes = Math.min(360, 15 * (2 ** Math.min(5, Number(notification.attempts || 1) - 1)));
      const retryAfter = Number(error?.retryAfterSeconds);
      const retryAfterMs = Number.isSafeInteger(retryAfter) && retryAfter > 0
        ? (retryAfter + 1) * 1000
        : 0;
      const nextAttempt = new Date(Date.now() + Math.max(delayMinutes * 60_000, retryAfterMs)).toISOString();
      const errorMessage = String(error?.message || error).slice(0, 500);
      const errorAssignment = notification.error_code === "source_history_changed"
        ? "last_error = ?"
        : "last_error = COALESCE(last_error, ?)";
      await db.prepare(
        "UPDATE history_analysis_job_notifications SET status = 'pending', claimed_at = NULL, " +
        "next_attempt_at = ?, " + errorAssignment + ", updated_at = NOW() " +
        "WHERE job_id = ? AND status = 'sending' AND claimed_at = ?"
      ).bind(nextAttempt, errorMessage, notification.job_id, notification.claimed_at).run();
      failed++;
      console.error("[MIB] History failure notification will be retried:", {
        jobId: notification.job_id,
        attempt: notification.attempts,
        nextAttempt,
      });
    }
  }

  return { claimed: claimed.results?.length || 0, sent, failed };
}
