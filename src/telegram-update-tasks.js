import { COMMAND_REPLY_CATALOG, getCommandReply } from "./command-replies.js";

export const TELEGRAM_UPDATE_TASK_LEASE_MS = 6 * 60 * 1000;
export const TELEGRAM_UPDATE_PROCESSING_DEADLINE_MS = 30 * 1000;
export const TELEGRAM_TOPIC_SELECTION_PROCESSING_DEADLINE_MS = 180 * 1000;

export function resolveTelegramProcessingDeadlineMs({
  commandName = null,
  isHistoryAnalysis = false,
  isHistoryTopicSelection = false,
} = {}) {
  if (commandName === "ask" || isHistoryAnalysis) return 5 * 60 * 1000;
  if (isHistoryTopicSelection) return TELEGRAM_TOPIC_SELECTION_PROCESSING_DEADLINE_MS;
  return TELEGRAM_UPDATE_PROCESSING_DEADLINE_MS;
}
export const TELEGRAM_UPDATE_DELIVERY_DEADLINE_MS = 30 * 1000;
export const TELEGRAM_PROCESSING_DEADLINE_RESPONSE =
  COMMAND_REPLY_CATALOG.processing_deadline.defaults.template;

function validUpdateId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id >= 0 ? id : null;
}

function normalizeParts(parts) {
  if (!Array.isArray(parts) || parts.length === 0 ||
      parts.some(part => typeof part !== "string" || !part.trim())) {
    throw new TypeError("Telegram response parts must be a non-empty array of non-empty strings");
  }
  return parts;
}

// The durable task stores command metadata, never raw command arguments or message text.
export async function claimTelegramUpdateTask(db, {
  updateId, chatId, replyToMessageId = null, commandName = null,
  persistHistory = false, processingDeadlineMs = TELEGRAM_UPDATE_PROCESSING_DEADLINE_MS,
  processingLockToken = null, token = crypto.randomUUID(),
} = {}) {
  const id = validUpdateId(updateId);
  if (id == null || chatId == null) throw new TypeError("A valid update ID and chat ID are required");

  const inserted = await db.prepare(
    "INSERT INTO mib_telegram_update_tasks " +
    "(update_id, chat_id, reply_to_message_id, command_name, persist_history, status, lease_token, lease_until, processing_deadline_at, processing_lock_token) " +
    "VALUES (?, ?, ?, ?, ?, 'processing', ?, NOW() + (? * INTERVAL '1 millisecond'), NOW() + (? * INTERVAL '1 millisecond'), ?) " +
    "ON CONFLICT(update_id) DO NOTHING RETURNING *"
  ).bind(id, chatId, replyToMessageId, commandName, Boolean(persistHistory), token, TELEGRAM_UPDATE_TASK_LEASE_MS, Math.max(1, Math.trunc(Number(processingDeadlineMs) || TELEGRAM_UPDATE_PROCESSING_DEADLINE_MS)), processingLockToken).first();
  if (inserted) return { claimed: true, token, task: inserted };

  const existing = await getTelegramUpdateTask(db, id);
  if (!existing) return { claimed: false, missing: true };
  if (existing.status === "blocked") {
    return { claimed: false, blocked: true, inProgress: true, task: existing };
  }
  if (["completed", "ignored", "failed"].includes(existing.status)) {
    return { claimed: false, terminal: true, failed: existing.status === "failed", task: existing };
  }

  const expiredDeadline = existing.status === "processing"
    ? existing.processing_deadline_at && new Date(existing.processing_deadline_at).getTime() <= Date.now()
    : ["prepared", "delivering"].includes(existing.status) &&
      existing.delivery_deadline_at && new Date(existing.delivery_deadline_at).getTime() <= Date.now();
  if (expiredDeadline && existing.status === "processing") {
    const historyJob = await db.prepare(
      "SELECT id FROM history_analysis_jobs WHERE telegram_update_id = ? LIMIT 1"
    ).bind(id).first();
    if (historyJob?.id) {
      const terminalHistoryTask = await db.prepare(
        "WITH released AS (DELETE FROM mib_processing_lock AS lock WHERE lock.id = 1 AND lock.token = " +
        "(SELECT processing_lock_token FROM mib_telegram_update_tasks WHERE update_id = ?) " +
        "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs AS job " +
        "WHERE job.telegram_update_id = ? AND job.processing_lock_token = lock.token " +
        "AND ((job.status IN ('queued', 'running') AND job.processing_deadline_at > NOW()) " +
        "OR (job.status IN ('completed', 'sending') AND job.delivery_deadline_at > NOW()))) RETURNING token) " +
        "UPDATE mib_telegram_update_tasks SET status = 'failed', processing_lock_token = NULL, " +
        "response_parts = NULL, next_attempt_at = NULL, lease_token = NULL, lease_until = NULL, " +
        "last_error = 'History analysis Workflow owns this request', updated_at = NOW() " +
        "WHERE update_id = ? AND status = 'processing' AND processing_deadline_at <= NOW() RETURNING *"
      ).bind(id, id, id).first();
      if (terminalHistoryTask) return { claimed: false, terminal: true, failed: true, task: terminalHistoryTask };
    }
    if (new Date(existing.processing_deadline_at).getTime() + TELEGRAM_UPDATE_DELIVERY_DEADLINE_MS <= Date.now()) {
      const terminal = await db.prepare(
        "WITH released AS (DELETE FROM mib_processing_lock WHERE id = 1 AND token = " +
        "(SELECT processing_lock_token FROM mib_telegram_update_tasks WHERE update_id = ?) RETURNING token) " +
        "UPDATE mib_telegram_update_tasks SET status = 'failed', processing_lock_token = NULL, response_parts = NULL, " +
        "next_attempt_at = NULL, lease_token = NULL, lease_until = NULL, " +
        "last_error = 'Absolute request deadline expired', updated_at = NOW() " +
        "WHERE update_id = ? AND status = 'processing' AND processing_deadline_at <= NOW() RETURNING *"
      ).bind(id, id).first();
      if (terminal) return { claimed: false, terminal: true, failed: true, task: terminal };
    }
    const deadlineResponse = await getCommandReply(db, "processing_deadline");
    const preparedFailure = await db.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'delivering', response_parts = jsonb_build_array(?::text), " +
      "next_part_index = 0, next_attempt_at = NULL, delivery_deadline_at = processing_deadline_at + INTERVAL '30 seconds', " +
      "lease_token = ?, lease_until = NOW() + (? * INTERVAL '1 millisecond'), processing_lock_token = ?, attempt_count = attempt_count + 1, " +
      "last_error = 'Processing deadline expired', updated_at = NOW() " +
      "WHERE update_id = ? AND status = 'processing' AND processing_deadline_at <= NOW() " +
      "AND processing_deadline_at + INTERVAL '30 seconds' > NOW() RETURNING *"
    ).bind(deadlineResponse,
      token, TELEGRAM_UPDATE_TASK_LEASE_MS, processingLockToken, id).first();
    if (preparedFailure) return { claimed: true, resumeDelivery: true, token, task: preparedFailure };
  } else if (expiredDeadline) {
    const expired = await db.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'blocked', next_attempt_at = NULL, " +
      "lease_token = NULL, lease_until = NULL, processing_lock_token = NULL, " +
      "last_error = COALESCE(last_error, 'Absolute delivery deadline expired; Creator action required'), updated_at = NOW() " +
      "WHERE update_id = ? AND status IN ('prepared', 'delivering') AND delivery_deadline_at <= NOW() RETURNING *"
    ).bind(id).first();
    if (expired) return { claimed: false, blocked: true, inProgress: true, task: expired };
  }

  if (["prepared", "delivering"].includes(existing.status)) {
    const resumed = await db.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'delivering', lease_token = ?, next_attempt_at = NULL, " +
      "lease_until = NOW() + (? * INTERVAL '1 millisecond'), processing_lock_token = ?, attempt_count = attempt_count + 1, updated_at = NOW() " +
      "WHERE update_id = ? AND status IN ('prepared', 'delivering') AND lease_until <= NOW() AND delivery_deadline_at > NOW() AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()) RETURNING *"
    ).bind(token, TELEGRAM_UPDATE_TASK_LEASE_MS, processingLockToken, id).first();
    return resumed
      ? { claimed: true, resumeDelivery: true, token, task: resumed }
      : { claimed: false, inProgress: true, task: existing };
  }

  if (existing.status === "processing" && new Date(existing.lease_until).getTime() > Date.now()) {
    return { claimed: false, inProgress: true, task: existing };
  }

  // A crash during command execution leaves side effects uncertain. Never rerun
  // the command automatically: only prepared/delivering responses are replay-safe.
  const abandoned = await db.prepare(
    "WITH released AS (DELETE FROM mib_processing_lock WHERE id = 1 AND token = " +
    "(SELECT processing_lock_token FROM mib_telegram_update_tasks WHERE update_id = ?) RETURNING token) " +
    "UPDATE mib_telegram_update_tasks SET status = 'failed', processing_lock_token = NULL, lease_token = NULL, lease_until = NULL, " +
    "last_error = COALESCE(last_error, 'Execution lease expired before a response was prepared'), updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'processing' AND lease_until <= NOW() AND processing_deadline_at > NOW() RETURNING *"
  ).bind(id, id).first();
  return abandoned
    ? { claimed: false, terminal: true, failed: true, task: abandoned }
    : { claimed: false, inProgress: true, task: existing };
}

export async function getTelegramUpdateTask(db, updateId) {
  const id = validUpdateId(updateId);
  if (id == null) return null;
  return db.prepare("SELECT * FROM mib_telegram_update_tasks WHERE update_id = ?").bind(id).first();
}

// A task token is checked immediately before every external Telegram send.
// Database checkpoints already fence stale owners; this preflight also prevents
// a suspended executor from starting another fragment after recovery rotated its token.
export async function hasActiveTelegramUpdateTaskLease(db, updateId, token) {
  const id = validUpdateId(updateId);
  if (id == null || !token) return false;
  const active = await db.prepare(
    "SELECT update_id FROM mib_telegram_update_tasks " +
    "WHERE update_id = ? AND status = 'delivering' AND lease_token = ? AND lease_until > NOW() AND delivery_deadline_at > NOW()"
  ).bind(id, token).first();
  return Boolean(active?.update_id);
}

export async function prepareTelegramUpdateDeadlineFailureResponse(db, updateId, token) {
  const id = validUpdateId(updateId);
  if (id == null || !token) return false;
  const deadlineResponse = await getCommandReply(db, "processing_deadline");
  const result = await db.prepare(
    "UPDATE mib_telegram_update_tasks SET status = 'prepared', response_parts = jsonb_build_array(?::text), " +
    "next_part_index = 0, next_attempt_at = NULL, delivery_deadline_at = processing_deadline_at + INTERVAL '30 seconds', " +
    "lease_until = NOW() + (? * INTERVAL '1 millisecond'), last_error = 'Processing deadline expired', updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'processing' AND lease_token = ? AND lease_until > NOW() " +
    "AND processing_deadline_at <= NOW() AND processing_deadline_at + INTERVAL '30 seconds' > NOW() RETURNING update_id"
  ).bind(deadlineResponse, TELEGRAM_UPDATE_TASK_LEASE_MS, id, token).first();
  return Boolean(result?.update_id);
}

export async function prepareTelegramUpdateResponse(db, updateId, token, parts) {
  const id = validUpdateId(updateId);
  const responseParts = normalizeParts(parts);
  if (id == null || !token) return false;
  const result = await db.prepare(
    "UPDATE mib_telegram_update_tasks SET status = 'prepared', response_parts = ?::jsonb, " +
    "next_part_index = 0, next_attempt_at = NULL, delivery_deadline_at = NOW() + (? * INTERVAL '1 millisecond'), " +
    "lease_until = NOW() + (? * INTERVAL '1 millisecond'), updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'processing' AND lease_token = ? AND lease_until > NOW() " +
    "AND processing_deadline_at > NOW() RETURNING update_id"
  ).bind(JSON.stringify(responseParts), TELEGRAM_UPDATE_DELIVERY_DEADLINE_MS, TELEGRAM_UPDATE_TASK_LEASE_MS, id, token).first();
  return Boolean(result?.update_id);
}

export async function claimTelegramUpdateTaskDelivery(db, updateId, token) {
  const id = validUpdateId(updateId);
  if (id == null || !token) return null;
  return db.prepare(
    "UPDATE mib_telegram_update_tasks SET status = 'delivering', " +
    "lease_until = NOW() + (? * INTERVAL '1 millisecond'), updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'prepared' AND lease_token = ? AND lease_until > NOW() AND delivery_deadline_at > NOW() RETURNING *"
  ).bind(TELEGRAM_UPDATE_TASK_LEASE_MS, id, token).first();
}

export async function advanceTelegramUpdateDeliveryInTransaction(tx, updateId, token, expectedPartIndex, telegramMessageId) {
  const id = validUpdateId(updateId);
  const messageId = Number(telegramMessageId);
  if (id == null || !token || !Number.isSafeInteger(expectedPartIndex) || expectedPartIndex < 0 ||
      !Number.isSafeInteger(messageId) || messageId <= 0) return false;
  const result = await tx.prepare(
    "UPDATE mib_telegram_update_tasks SET next_part_index = next_part_index + 1, " +
    "telegram_message_ids = telegram_message_ids || jsonb_build_array(?::bigint), " +
    "next_attempt_at = NULL, last_error = NULL, lease_until = NOW() + (? * INTERVAL '1 millisecond'), updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'delivering' AND lease_token = ? AND lease_until > NOW() AND delivery_deadline_at > NOW() AND next_part_index = ? " +
    "RETURNING next_part_index"
  ).bind(messageId, TELEGRAM_UPDATE_TASK_LEASE_MS, id, token, expectedPartIndex).first();
  return Number(result?.next_part_index) === expectedPartIndex + 1;
}

export async function advanceTelegramUpdateDelivery(db, updateId, token, expectedPartIndex, telegramMessageId) {
  return advanceTelegramUpdateDeliveryInTransaction(db, updateId, token, expectedPartIndex, telegramMessageId);
}

export async function completeTelegramUpdateTask(db, updateId, token) {
  const id = validUpdateId(updateId);
  if (id == null || !token) return false;
  const result = await db.prepare(
    "WITH candidate AS MATERIALIZED (" +
    "SELECT update_id, processing_lock_token FROM mib_telegram_update_tasks " +
    "WHERE update_id = ? AND status = 'delivering' AND lease_token = ? AND lease_until > NOW() " +
    "AND delivery_deadline_at > NOW() AND next_part_index = jsonb_array_length(response_parts) FOR UPDATE), " +
    "released AS (" +
    "DELETE FROM mib_processing_lock AS lock USING candidate " +
    "WHERE lock.id = 1 AND lock.token = candidate.processing_lock_token " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs AS job " +
    "WHERE job.telegram_update_id = candidate.update_id " +
    "AND job.processing_lock_token = candidate.processing_lock_token " +
    "AND ((job.status IN ('queued', 'running') AND job.processing_deadline_at > NOW()) " +
    "OR (job.status IN ('completed', 'sending') AND job.delivery_deadline_at > NOW()))) " +
    "RETURNING lock.token), " +
    "completed AS (" +
    "UPDATE mib_telegram_update_tasks AS task SET status = 'completed', response_parts = NULL, " +
    "next_attempt_at = NULL, processing_lock_token = NULL, lease_token = NULL, lease_until = NULL, " +
    "completed_at = NOW(), updated_at = NOW() FROM candidate " +
    "WHERE task.update_id = candidate.update_id RETURNING task.update_id) " +
    "SELECT update_id FROM completed"
  ).bind(id, token).first();
  return Boolean(result?.update_id);
}

export async function completeTelegramUpdateTaskWithoutResponse(db, updateId, token) {
  const id = validUpdateId(updateId);
  if (id == null || !token) return false;
  const result = await db.prepare(
    "WITH candidate AS MATERIALIZED (" +
    "SELECT update_id, processing_lock_token FROM mib_telegram_update_tasks " +
    "WHERE update_id = ? AND status = 'processing' AND lease_token = ? AND lease_until > NOW() " +
    "AND processing_deadline_at > NOW() FOR UPDATE), " +
    "released AS (" +
    "DELETE FROM mib_processing_lock AS lock USING candidate " +
    "WHERE lock.id = 1 AND lock.token = candidate.processing_lock_token " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs AS job " +
    "WHERE job.telegram_update_id = candidate.update_id " +
    "AND job.processing_lock_token = candidate.processing_lock_token " +
    "AND ((job.status IN ('queued', 'running') AND job.processing_deadline_at > NOW()) " +
    "OR (job.status IN ('completed', 'sending') AND job.delivery_deadline_at > NOW()))) " +
    "RETURNING lock.token), " +
    "completed AS (" +
    "UPDATE mib_telegram_update_tasks AS task SET status = 'completed', processing_lock_token = NULL, " +
    "lease_token = NULL, lease_until = NULL, completed_at = NOW(), updated_at = NOW() " +
    "FROM candidate WHERE task.update_id = candidate.update_id RETURNING task.update_id) " +
    "SELECT update_id FROM completed"
  ).bind(id, token).first();
  return Boolean(result?.update_id);
}

// A webhook retry can confirm that a durable history Workflow now owns the
// original request. Complete only its still-processing acknowledgement task;
// never release the Workflow's global processing lock from this path.
export async function completeTelegramUpdateTaskForHistoryJob(db, updateId, jobId) {
  const id = validUpdateId(updateId);
  if (id == null || !jobId) return false;
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const job = await tx.prepare(
      "SELECT id FROM history_analysis_jobs WHERE id = ? AND telegram_update_id = ? " +
      "AND (workflow_run_id IS NOT NULL OR status IN ('sent', 'failed'))"
    ).bind(jobId, id).first();
    if (!job?.id) return false;
    const completed = await tx.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'completed', response_parts = NULL, " +
      "next_attempt_at = NULL, processing_lock_token = NULL, lease_token = NULL, lease_until = NULL, " +
      "completed_at = NOW(), updated_at = NOW() " +
      "WHERE update_id = ? AND status = 'processing' RETURNING update_id"
    ).bind(id).first();
    return Boolean(completed?.update_id);
  });
}

export async function renewTelegramUpdateTaskLease(db, updateId, token) {
  const id = validUpdateId(updateId);
  if (id == null || !token) return false;
  const result = await db.prepare(
    "UPDATE mib_telegram_update_tasks SET lease_until = NOW() + (? * INTERVAL '1 millisecond'), updated_at = NOW() " +
    "WHERE update_id = ? AND status IN ('processing', 'prepared', 'delivering') " +
    "AND lease_token = ? AND lease_until > NOW() " +
    "AND ((status = 'processing' AND processing_deadline_at > NOW()) OR " +
    "(status IN ('prepared', 'delivering') AND delivery_deadline_at > NOW())) RETURNING update_id"
  ).bind(TELEGRAM_UPDATE_TASK_LEASE_MS, id, token).first();
  return Boolean(result?.update_id);
}

export async function listRecoverableTelegramUpdateTasks(db, limit = 20) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
  const result = await db.prepare(
    "SELECT task.update_id FROM mib_telegram_update_tasks AS task " +
    "WHERE task.status IN ('prepared', 'delivering') AND task.delivery_deadline_at > NOW() AND task.lease_until <= NOW() " +
    "AND (task.next_attempt_at IS NULL OR task.next_attempt_at <= NOW()) " +
    "AND NOT EXISTS (" +
      "SELECT 1 FROM mib_telegram_update_tasks AS earlier " +
      "WHERE (earlier.created_at, earlier.update_id) < (task.created_at, task.update_id) " +
      "AND (earlier.status IN ('prepared', 'delivering', 'blocked') " +
      "OR (earlier.status = 'processing' AND earlier.lease_until > NOW()))" +
    ") " +
    "ORDER BY task.created_at ASC, task.update_id ASC LIMIT ?"
  ).bind(safeLimit).all();
  return (result.results || []).map(row => Number(row.update_id));
}

export async function failExpiredTelegramUpdateTasks(db, { limit = 500 } = {}) {
  const safeLimit = Math.max(1, Math.min(5000, Math.trunc(limit) || 500));
  const deadlineResponse = await getCommandReply(db, "processing_deadline");
  const result = await db.prepare(
    "WITH expired AS MATERIALIZED (" +
    "SELECT update_id, processing_lock_token FROM mib_telegram_update_tasks " +
    "WHERE (status = 'processing' AND (lease_until <= NOW() OR processing_deadline_at <= NOW())) " +
    "OR (status IN ('prepared', 'delivering') AND delivery_deadline_at <= NOW()) " +
    "ORDER BY COALESCE(processing_deadline_at, delivery_deadline_at) ASC, update_id ASC LIMIT ?), " +
    "released AS (DELETE FROM mib_processing_lock AS lock WHERE lock.id = 1 AND lock.token IN " +
    "(SELECT processing_lock_token FROM expired WHERE processing_lock_token IS NOT NULL) " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs AS job JOIN expired AS task " +
    "ON task.update_id = job.telegram_update_id WHERE job.processing_lock_token = lock.token " +
    "AND ((job.status IN ('queued', 'running') AND job.processing_deadline_at > NOW()) " +
    "OR (job.status IN ('completed', 'sending') AND job.delivery_deadline_at > NOW()))) RETURNING token) " +
    "UPDATE mib_telegram_update_tasks AS task SET " +
    "status = CASE WHEN task.status = 'processing' AND task.processing_deadline_at <= NOW() " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs job WHERE job.telegram_update_id = task.update_id) " +
    "AND task.processing_deadline_at + INTERVAL '30 seconds' > NOW() THEN 'prepared' " +
    "WHEN task.status IN ('prepared', 'delivering') THEN 'blocked' ELSE 'failed' END, " +
    "response_parts = CASE WHEN task.status = 'processing' AND task.processing_deadline_at <= NOW() " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs job WHERE job.telegram_update_id = task.update_id) " +
    "AND task.processing_deadline_at + INTERVAL '30 seconds' > NOW() " +
    "THEN jsonb_build_array(?::text) " +
    "WHEN task.status IN ('prepared', 'delivering') THEN task.response_parts ELSE NULL END, " +
    "next_part_index = CASE WHEN task.status IN ('prepared', 'delivering') THEN task.next_part_index ELSE 0 END, " +
    "next_attempt_at = NULL, " +
    "delivery_deadline_at = CASE WHEN task.status = 'processing' AND task.processing_deadline_at <= NOW() " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs job WHERE job.telegram_update_id = task.update_id) " +
    "THEN task.processing_deadline_at + INTERVAL '30 seconds' ELSE task.delivery_deadline_at END, " +
    "lease_until = CASE WHEN task.status = 'processing' AND task.processing_deadline_at <= NOW() " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs job WHERE job.telegram_update_id = task.update_id) " +
    "AND task.processing_deadline_at + INTERVAL '30 seconds' > NOW() THEN NOW() ELSE NULL END, " +
    "lease_token = CASE WHEN task.status = 'processing' AND task.processing_deadline_at <= NOW() " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs job WHERE job.telegram_update_id = task.update_id) " +
    "AND task.processing_deadline_at + INTERVAL '30 seconds' > NOW() THEN task.lease_token ELSE NULL END, " +
    "processing_lock_token = NULL, " +
    "last_error = COALESCE(task.last_error, CASE " +
    "WHEN task.status = 'processing' AND task.processing_deadline_at <= NOW() " +
    "AND EXISTS (SELECT 1 FROM history_analysis_jobs job WHERE job.telegram_update_id = task.update_id) THEN 'History analysis Workflow owns this request' " +
    "WHEN task.status = 'processing' AND task.processing_deadline_at <= NOW() THEN 'Processing deadline expired' " +
    "WHEN task.status = 'processing' THEN 'Execution lease expired before a response was prepared' " +
    "ELSE 'Absolute delivery deadline expired; Creator action required' END), updated_at = NOW() " +
    "FROM expired WHERE task.update_id = expired.update_id AND task.status IN ('processing', 'prepared', 'delivering') " +
    "AND ((task.status = 'processing' AND (task.lease_until <= NOW() OR task.processing_deadline_at <= NOW())) " +
    "OR (task.status IN ('prepared', 'delivering') AND task.delivery_deadline_at <= NOW())) RETURNING task.update_id"
  ).bind(safeLimit, deadlineResponse).all();
  return result.results?.length || 0;
}

export async function markTelegramUpdateTaskFailed(db, updateId, token, error) {
  const id = validUpdateId(updateId);
  if (id == null || !token) return false;
  const result = await db.prepare(
    "WITH candidate AS MATERIALIZED (" +
    "SELECT update_id, processing_lock_token FROM mib_telegram_update_tasks " +
    "WHERE update_id = ? AND status IN ('processing', 'prepared', 'delivering') " +
    "AND lease_token = ? AND lease_until > NOW() FOR UPDATE), " +
    "released AS (" +
    "DELETE FROM mib_processing_lock AS lock USING candidate " +
    "WHERE lock.id = 1 AND lock.token = candidate.processing_lock_token " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs AS job " +
    "WHERE job.telegram_update_id = candidate.update_id AND job.processing_lock_token = candidate.processing_lock_token " +
    "AND ((job.status IN ('queued', 'running') AND job.processing_deadline_at > NOW()) " +
    "OR (job.status IN ('completed', 'sending') AND job.delivery_deadline_at > NOW()))) RETURNING lock.token), " +
    "failed AS (" +
    "UPDATE mib_telegram_update_tasks AS task SET status = 'failed', response_parts = NULL, next_attempt_at = NULL, " +
    "processing_lock_token = NULL, lease_token = NULL, lease_until = NULL, last_error = ?, updated_at = NOW() " +
    "FROM candidate WHERE task.update_id = candidate.update_id RETURNING task.update_id) " +
    "SELECT update_id FROM failed"
  ).bind(id, token, String(error || "unknown").slice(0, 1000)).first();
  return Boolean(result?.update_id);
}

export async function deferTelegramUpdateTaskDelivery(db, updateId, token, error, retryAfterSeconds = null) {
  const id = validUpdateId(updateId);
  if (id == null || !token) return false;
  const delay = Number(retryAfterSeconds);
  const delaySeconds = Number.isSafeInteger(delay) && delay > 0 ? delay : 0;
  const rawMessage = String(error instanceof Error ? error.message : error || "unknown Telegram delivery error");
  const message = error?.name === "TelegramApiError"
    ? JSON.stringify({
        type: "telegram_api",
        message: rawMessage.slice(0, 600),
        httpStatus: Number.isInteger(error.httpStatus) ? error.httpStatus : null,
        errorCode: Number.isInteger(error.errorCode) ? error.errorCode : null,
        retryAfterSeconds: Number.isSafeInteger(error.retryAfterSeconds) ? error.retryAfterSeconds : null,
        migrateToChatId: Number.isSafeInteger(error.migrateToChatId) ? error.migrateToChatId : null,
      }).slice(0, 1000)
    : rawMessage.slice(0, 1000);
  const permanentTelegramRejection = error?.name === "TelegramApiError" &&
    Number.isInteger(error.httpStatus) && error.httpStatus >= 400 &&
    error.httpStatus < 500 && error.httpStatus !== 429;
  const terminal = await db.prepare(
    "WITH candidate AS MATERIALIZED (" +
    "SELECT update_id, processing_lock_token FROM mib_telegram_update_tasks " +
    "WHERE update_id = ? AND status = 'delivering' AND lease_token = ? AND lease_until > NOW() " +
    "AND (delivery_deadline_at <= NOW() OR NOW() + (? * INTERVAL '1 second') >= delivery_deadline_at OR ?::boolean) FOR UPDATE), " +
    "released AS (" +
    "DELETE FROM mib_processing_lock AS lock USING candidate " +
    "WHERE lock.id = 1 AND lock.token = candidate.processing_lock_token " +
    "AND NOT EXISTS (SELECT 1 FROM history_analysis_jobs AS job " +
    "WHERE job.telegram_update_id = candidate.update_id AND job.processing_lock_token = candidate.processing_lock_token " +
    "AND ((job.status IN ('queued', 'running') AND job.processing_deadline_at > NOW()) " +
    "OR (job.status IN ('completed', 'sending') AND job.delivery_deadline_at > NOW()))) RETURNING lock.token), " +
    "blocked AS (" +
    "UPDATE mib_telegram_update_tasks AS task SET status = 'blocked', next_attempt_at = NULL, " +
    "processing_lock_token = NULL, lease_token = NULL, lease_until = NULL, last_error = ?, updated_at = NOW() " +
    "FROM candidate WHERE task.update_id = candidate.update_id RETURNING task.update_id) " +
    "SELECT update_id FROM blocked"
  ).bind(id, token, delaySeconds, permanentTelegramRejection, message).first();
  if (terminal?.update_id) return true;
  const result = await db.prepare(
    "UPDATE mib_telegram_update_tasks SET lease_until = NOW(), " +
    "next_attempt_at = NOW() + (? * INTERVAL '1 second'), last_error = ?, updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'delivering' AND lease_token = ? AND lease_until > NOW() AND delivery_deadline_at > NOW() RETURNING update_id"
  ).bind(delaySeconds, message, id, token).first();
  return Boolean(result?.update_id);
}

export async function listBlockedTelegramUpdateTasks(db, limit = 20) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
  const result = await db.prepare(
    "SELECT update_id::text AS update_id, chat_id::text AS chat_id, command_name, " +
    "next_part_index, jsonb_array_length(response_parts) AS part_count, last_error, created_at, updated_at " +
    "FROM mib_telegram_update_tasks WHERE status = 'blocked' " +
    "ORDER BY created_at ASC, update_id ASC LIMIT ?"
  ).bind(safeLimit).all();
  return result.results || [];
}

async function verifyCreatorDeliveryAction(tx, processingLockToken, adminUpdateId) {
  if (!processingLockToken || adminUpdateId == null) return false;
  const owner = await tx.prepare(
    "SELECT task.update_id FROM mib_telegram_update_tasks AS task " +
    "JOIN mib_processing_lock AS lock ON lock.id = 1 AND lock.token = task.processing_lock_token " +
    "WHERE task.update_id = ? AND task.status = 'processing' AND task.lease_until > NOW() " +
    "AND task.processing_lock_token = ? AND lock.lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint"
  ).bind(Number(adminUpdateId), processingLockToken).first();
  return Boolean(owner?.update_id);
}

export async function retryBlockedTelegramUpdateTask(db, updateId, { processingLockToken, adminUpdateId } = {}) {
  const id = validUpdateId(updateId);
  if (id == null) return { retried: false, reason: "invalid_update_id" };
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    if (!await verifyCreatorDeliveryAction(tx, processingLockToken, adminUpdateId)) {
      return { retried: false, reason: "not_owner" };
    }
    const leaseToken = crypto.randomUUID();
    const retried = await tx.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'prepared', lease_token = ?, lease_until = NOW(), " +
      "next_attempt_at = NOW(), delivery_deadline_at = NOW() + INTERVAL '1 day', processing_lock_token = NULL, " +
      "attempt_count = attempt_count + 1, updated_at = NOW() " +
      "WHERE update_id = ? AND status = 'blocked' AND response_parts IS NOT NULL " +
      "AND next_part_index < jsonb_array_length(response_parts) RETURNING update_id"
    ).bind(leaseToken, id).first();
    return retried?.update_id
      ? { retried: true, updateId: String(retried.update_id) }
      : { retried: false, reason: "not_blocked_or_response_missing" };
  });
}

export async function cancelBlockedTelegramUpdateTask(db, updateId, { processingLockToken, adminUpdateId } = {}) {
  const id = validUpdateId(updateId);
  if (id == null) return { cancelled: false, reason: "invalid_update_id" };
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    if (!await verifyCreatorDeliveryAction(tx, processingLockToken, adminUpdateId)) {
      return { cancelled: false, reason: "not_owner" };
    }
    const cancelled = await tx.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'failed', response_parts = NULL, next_attempt_at = NULL, " +
      "processing_lock_token = NULL, lease_token = NULL, lease_until = NULL, " +
      "last_error = 'Manually cancelled by Creator', completed_at = NOW(), updated_at = NOW() " +
      "WHERE update_id = ? AND status = 'blocked' RETURNING update_id"
    ).bind(id).first();
    return cancelled?.update_id
      ? { cancelled: true, updateId: String(cancelled.update_id) }
      : { cancelled: false, reason: "not_blocked" };
  });
}

async function verifyControlProcessingLock(tx, processingLockToken) {
  if (!processingLockToken) return false;
  const owner = await tx.prepare(
    "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ? " +
    "AND lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint"
  ).bind(processingLockToken).first();
  return owner?.token === processingLockToken;
}

export async function retryBlockedTelegramUpdateTaskFromControl(db, updateId, {
  processingLockToken,
  actorTelegramId,
} = {}) {
  const id = validUpdateId(updateId);
  if (id == null) return { retried: false, reason: "invalid_update_id" };
  if (!actorTelegramId || !/^\d+$/.test(String(actorTelegramId))) {
    return { retried: false, reason: "invalid_actor" };
  }

  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    if (!await verifyControlProcessingLock(tx, processingLockToken)) {
      return { retried: false, reason: "not_owner" };
    }

    const task = await tx.prepare(
      "SELECT task.update_id::text AS update_id, task.chat_id::text AS chat_id, " +
      "task.attempt_count, task.next_part_index, jsonb_array_length(task.response_parts) AS part_count " +
      "FROM mib_telegram_update_tasks AS task " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = task.chat_id " +
      "WHERE task.update_id = ? AND task.status = 'blocked' " +
      "AND task.response_parts IS NOT NULL " +
      "AND task.next_part_index < jsonb_array_length(task.response_parts) " +
      "FOR UPDATE OF task"
    ).bind(id).first();
    if (!task) return { retried: false, reason: "not_blocked_or_not_authorized" };

    const oldestBlocked = await tx.prepare(
      "SELECT update_id::text AS update_id FROM mib_telegram_update_tasks " +
      "WHERE status = 'blocked' ORDER BY created_at ASC, update_id ASC LIMIT 1"
    ).first();
    if (String(oldestBlocked?.update_id || "") !== String(task.update_id)) {
      return { retried: false, reason: "not_oldest_blocked_task" };
    }

    const leaseToken = crypto.randomUUID();
    const retried = await tx.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'prepared', lease_token = ?, lease_until = NOW(), " +
      "next_attempt_at = NOW(), delivery_deadline_at = NOW() + INTERVAL '1 day', " +
      "processing_lock_token = NULL, attempt_count = attempt_count + 1, updated_at = NOW() " +
      "WHERE update_id = ? AND status = 'blocked' AND response_parts IS NOT NULL " +
      "AND next_part_index < jsonb_array_length(response_parts) RETURNING attempt_count"
    ).bind(leaseToken, id).first();
    if (!retried) return { retried: false, reason: "state_changed" };

    await tx.prepare(
      "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
      "VALUES (?, ?, 'telegram_delivery_retried', ?::jsonb)"
    ).bind(
      actorTelegramId,
      task.chat_id,
      JSON.stringify({
        updateId: String(task.update_id),
        attemptCount: Number(retried.attempt_count),
        completedParts: Number(task.next_part_index),
        totalParts: Number(task.part_count),
      }),
    ).run();

    return {
      retried: true,
      updateId: String(task.update_id),
      chatId: String(task.chat_id),
      attemptCount: Number(retried.attempt_count),
      completedParts: Number(task.next_part_index),
      totalParts: Number(task.part_count),
    };
  });
}

export async function cancelBlockedTelegramUpdateTaskFromControl(db, updateId, {
  processingLockToken,
  actorTelegramId,
} = {}) {
  const id = validUpdateId(updateId);
  if (id == null) return { cancelled: false, reason: "invalid_update_id" };
  if (!actorTelegramId || !/^\d+$/.test(String(actorTelegramId))) {
    return { cancelled: false, reason: "invalid_actor" };
  }

  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    if (!await verifyControlProcessingLock(tx, processingLockToken)) {
      return { cancelled: false, reason: "not_owner" };
    }

    const task = await tx.prepare(
      "SELECT task.update_id::text AS update_id, task.chat_id::text AS chat_id, " +
      "task.attempt_count, task.next_part_index, jsonb_array_length(task.response_parts) AS part_count " +
      "FROM mib_telegram_update_tasks AS task " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = task.chat_id " +
      "WHERE task.update_id = ? AND task.status = 'blocked' " +
      "AND task.response_parts IS NOT NULL FOR UPDATE OF task"
    ).bind(id).first();
    if (!task) return { cancelled: false, reason: "not_blocked_or_not_authorized" };

    const oldestBlocked = await tx.prepare(
      "SELECT update_id::text AS update_id FROM mib_telegram_update_tasks " +
      "WHERE status = 'blocked' ORDER BY created_at ASC, update_id ASC LIMIT 1"
    ).first();
    if (String(oldestBlocked?.update_id || "") !== String(task.update_id)) {
      return { cancelled: false, reason: "not_oldest_blocked_task" };
    }

    const cancelled = await tx.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'failed', response_parts = NULL, next_attempt_at = NULL, " +
      "processing_lock_token = NULL, lease_token = NULL, lease_until = NULL, " +
      "last_error = 'Manually cancelled by Creator', completed_at = NOW(), updated_at = NOW() " +
      "WHERE update_id = ? AND status = 'blocked' RETURNING update_id"
    ).bind(id).first();
    if (!cancelled) return { cancelled: false, reason: "state_changed" };

    await tx.prepare(
      "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
      "VALUES (?, ?, 'telegram_delivery_cancelled', ?::jsonb)"
    ).bind(
      actorTelegramId,
      task.chat_id,
      JSON.stringify({
        updateId: String(task.update_id),
        attemptCount: Number(task.attempt_count),
        completedParts: Number(task.next_part_index),
        totalParts: Number(task.part_count),
      }),
    ).run();

    return {
      cancelled: true,
      updateId: String(task.update_id),
      chatId: String(task.chat_id),
    };
  });
}

export async function pruneTelegramUpdateTasks(db, { limit = 5000 } = {}) {
  const safeLimit = Math.max(1, Math.min(20000, Math.trunc(limit) || 5000));
  const result = await db.prepare(
    "WITH expired AS MATERIALIZED (" +
    "SELECT update_id FROM mib_telegram_update_tasks WHERE status IN ('completed', 'failed', 'ignored') AND updated_at < NOW() - INTERVAL '7 days' " +
    "ORDER BY updated_at ASC LIMIT ?) " +
    "DELETE FROM mib_telegram_update_tasks AS task USING expired WHERE task.update_id = expired.update_id"
  ).bind(safeLimit).run();
  return Number(result.meta?.changes || 0);
}
