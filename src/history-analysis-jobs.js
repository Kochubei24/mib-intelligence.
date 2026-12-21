import { randomUUID } from "node:crypto";

export function historyAnalysisWorkflowHookToken(jobId, executionGeneration) {
  if (!Number.isSafeInteger(Number(executionGeneration)) || Number(executionGeneration) < 1) {
    throw new TypeError("A positive history execution generation is required");
  }
  return `mib-history-analysis:${String(jobId)}:${Number(executionGeneration)}`;
}

const HISTORY_JOB_NEEDS_PRUNING =
  "(job.status IN ('queued', 'running', 'completed', 'sending') " +
  "OR job.question <> '' OR job.result_text IS NOT NULL OR job.requester_user_id IS NOT NULL " +
  "OR job.workflow_run_id IS NOT NULL OR job.is_creator OR job.message_count <> 0 " +
  "OR job.chunk_count <> 0 OR job.reduction_levels <> 0 OR job.delivery_part_count IS NOT NULL " +
  "OR job.send_claimed_at IS NOT NULL OR job.processing_lock_token IS NOT NULL " +
  "OR job.topic_catalog IS NOT NULL OR job.topic_catalog_expires_at IS NOT NULL " +
  "OR EXISTS (SELECT 1 FROM history_analysis_job_summaries AS summary WHERE summary.job_id = job.id) " +
  "OR EXISTS (SELECT 1 FROM history_analysis_job_deliveries AS delivery WHERE delivery.job_id = job.id) " +
  "OR EXISTS (SELECT 1 FROM history_analysis_job_messages AS source WHERE source.job_id = job.id) " +
  "OR EXISTS (SELECT 1 FROM history_analysis_job_notifications AS notice WHERE notice.job_id = job.id AND notice.status = 'sent'))";

async function pruneExpiredHistoryAnalysisJobsForChat(tx, chatId, limit = null) {
  // Serialize stale-job pruning with Workflow lock renewal and global lock claims.
  await tx.prepare(
    "SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))"
  ).run();
  // Enforce the short topic-selection lifetime even when its parent job remains
  // in the one-day operational-retention window.
  await tx.prepare(
    "UPDATE history_analysis_jobs SET topic_catalog = NULL, topic_catalog_expires_at = NULL " +
    "WHERE chat_id = ? AND topic_catalog_expires_at IS NOT NULL AND topic_catalog_expires_at <= NOW()"
  ).bind(chatId).run();
  await tx.prepare(
    "DELETE FROM history_analysis_topic_selections AS selection " +
    "WHERE selection.chat_id = ? AND (selection.expires_at <= NOW() OR NOT EXISTS (" +
    "SELECT 1 FROM history_analysis_jobs AS job WHERE job.id = selection.job_id " +
    "AND job.chat_id = selection.chat_id AND job.status = 'sent' " +
    "AND job.topic_catalog IS NOT NULL AND job.topic_catalog_expires_at > NOW()))"
  ).bind(chatId).run();
  const limitSql = Number.isInteger(limit) && limit > 0 ? " LIMIT ?" : "";
  const staleJobs = await tx.prepare(
    "SELECT job.id FROM history_analysis_jobs AS job " +
    "WHERE job.chat_id = ? AND " + HISTORY_JOB_NEEDS_PRUNING + " " +
    "AND job.updated_at < NOW() - INTERVAL '1 day' " +
    "AND NOT EXISTS (SELECT 1 FROM mib_processing_lock AS active_lock " +
    "WHERE active_lock.id = 1 AND active_lock.token = job.processing_lock_token " +
    "AND active_lock.lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint) " +
    "ORDER BY job.updated_at ASC, job.id ASC" + limitSql + " FOR UPDATE"
  ).bind(...(limitSql ? [chatId, limit] : [chatId])).all();
  const staleIds = (staleJobs.results || []).map(row => row.id);
  if (!staleIds.length) return 0;

  await tx.prepare(
    "DELETE FROM mib_processing_lock WHERE id = 1 AND token IN (" +
    "SELECT processing_lock_token FROM history_analysis_jobs WHERE id = ANY(?::uuid[]))"
  ).bind(staleIds).run();
  await tx.prepare(
    "UPDATE history_analysis_jobs SET processing_lock_token = NULL WHERE id = ANY(?::uuid[])"
  ).bind(staleIds).run();
  await tx.prepare(
    "UPDATE history_analysis_jobs SET " +
    "status = CASE WHEN status IN ('queued', 'running', 'completed', 'sending') THEN 'failed' ELSE status END, " +
    "error_code = CASE WHEN error_code IS NULL AND status IN ('queued', 'running', 'completed', 'sending') " +
    "THEN 'stale_job_expired' ELSE error_code END, " +
    "question = '', result_text = NULL, requester_user_id = NULL, workflow_run_id = NULL, " +
    "is_creator = FALSE, message_count = 0, chunk_count = 0, reduction_levels = 0, " +
    "delivery_part_count = NULL, send_claimed_at = NULL, analysis_mode = 'full_report', " +
    "topic_catalog = NULL, topic_catalog_expires_at = NULL, updated_at = NOW() " +
    "WHERE id = ANY(?::uuid[])"
  ).bind(staleIds).run();
  await tx.prepare(
    "DELETE FROM history_analysis_job_summaries WHERE job_id = ANY(?::uuid[])"
  ).bind(staleIds).run();
  await tx.prepare(
    "DELETE FROM history_analysis_job_deliveries WHERE job_id = ANY(?::uuid[])"
  ).bind(staleIds).run();
  await tx.prepare(
    "DELETE FROM history_analysis_job_notifications WHERE job_id = ANY(?::uuid[]) AND status = 'sent'"
  ).bind(staleIds).run();
  await tx.prepare(
    "DELETE FROM history_analysis_job_messages WHERE job_id = ANY(?::uuid[])"
  ).bind(staleIds).run();
  return staleIds.length;
}

export async function pruneExpiredHistoryAnalysisJobs(db, {
  chatLimit = 50,
  jobLimitPerChat = 500,
} = {}) {
  const safeChatLimit = Math.max(1, Math.min(200, Math.trunc(chatLimit) || 50));
  const safeJobLimit = Math.max(1, Math.min(2000, Math.trunc(jobLimitPerChat) || 500));

  // Fetch the bounded worklist outside the per-chat transactions. Each chat
  // must release its chat + global advisory locks before the next chat is
  // acquired; otherwise a transaction-level global lock could be held while
  // waiting for another chat lock, reversing the memory worker's lock order.
  const candidates = await db.prepare(
    "SELECT DISTINCT job.chat_id FROM history_analysis_jobs AS job " +
    "WHERE (((" + HISTORY_JOB_NEEDS_PRUNING + ") " +
    "AND job.updated_at < NOW() - INTERVAL '1 day') " +
    "OR (job.topic_catalog IS NOT NULL AND job.topic_catalog_expires_at <= NOW())) " +
    "AND NOT EXISTS (SELECT 1 FROM mib_processing_lock AS active_lock " +
    "WHERE active_lock.id = 1 AND active_lock.token = job.processing_lock_token " +
    "AND active_lock.lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint) " +
    "ORDER BY job.chat_id ASC LIMIT ?"
  ).bind(safeChatLimit).all();

  let jobsPruned = 0;
  let chatsProcessed = 0;
  for (const row of candidates.results || []) {
    const pruned = await db.transaction(async tx => {
      await tx.prepare(
        "SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))"
      ).bind(row.chat_id).run();
      return pruneExpiredHistoryAnalysisJobsForChat(
        tx,
        row.chat_id,
        safeJobLimit,
      );
    });
    jobsPruned += pruned;
    chatsProcessed++;
  }

  const remaining = await db.prepare(
    "SELECT EXISTS (" +
    "SELECT 1 FROM history_analysis_jobs AS job " +
    "WHERE (((" + HISTORY_JOB_NEEDS_PRUNING + ") " +
    "AND job.updated_at < NOW() - INTERVAL '1 day') " +
    "OR (job.topic_catalog IS NOT NULL AND job.topic_catalog_expires_at <= NOW())) " +
    "AND NOT EXISTS (SELECT 1 FROM mib_processing_lock AS active_lock " +
    "WHERE active_lock.id = 1 AND active_lock.token = job.processing_lock_token " +
    "AND active_lock.lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint) " +
    ") AS pending"
  ).first();

  return {
    chatsProcessed,
    jobsPruned,
    morePending: Boolean(remaining?.pending),
  };
}

export async function findHistoryAnalysisJobForRequest(db, chatId, requestMessageId) {
  if (chatId == null || requestMessageId == null) return null;
  return db.prepare(
    "SELECT id, status, workflow_run_id, processing_lock_token, execution_generation, workflow_start_next_attempt_at " +
    "FROM history_analysis_jobs WHERE chat_id = ? AND request_message_id = ? LIMIT 1"
  ).bind(chatId, requestMessageId).first();
}

export async function createHistoryAnalysisJob(db, {
  chatId,
  requestMessageId,
  requesterUserId,
  question,
  messageLimit = null,
  isCreator = false,
  processingLockToken = null,
  telegramUpdateId = null,
  analysisMode = "full_report",
}) {
  const id = randomUUID();

  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))").bind(chatId).run();

    await pruneExpiredHistoryAnalysisJobsForChat(tx, chatId);

    const inserted = await tx.prepare(
      "INSERT INTO history_analysis_jobs " +
      "(id, chat_id, request_message_id, requester_user_id, question, is_creator, analysis_mode, status, processing_lock_token, telegram_update_id, processing_deadline_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, COALESCE((SELECT processing_deadline_at FROM mib_telegram_update_tasks WHERE update_id = ?), NOW() + INTERVAL '5 minutes')) " +
      "ON CONFLICT(chat_id, request_message_id) DO NOTHING " +
      "RETURNING id, status"
    ).bind(
      id,
      chatId,
      requestMessageId,
      requesterUserId ?? null,
      String(question || "").trim(),
      Boolean(isCreator),
      analysisMode === "topic_catalog" ? "topic_catalog" : "full_report",
      processingLockToken,
      telegramUpdateId,
      telegramUpdateId,
    ).first();

    if (!inserted) {
      const existing = await tx.prepare(
        "SELECT id, status, message_count, chunk_count, workflow_run_id FROM history_analysis_jobs " +
        "WHERE chat_id = ? AND request_message_id = ?"
      ).bind(chatId, requestMessageId).first();
      return { ...(existing || {}), duplicate: true };
    }

    const requestedLimit = Number.isSafeInteger(Number(messageLimit)) && Number(messageLimit) > 0
      ? Math.trunc(Number(messageLimit))
      : null;
    const sourceSelection = requestedLimit == null
      ? ""
      : " LIMIT ?";
    const sourceParams = requestedLimit == null
      ? [id, chatId, requestMessageId]
      : [id, chatId, requestMessageId, requestedLimit];
    await tx.prepare(
      "INSERT INTO history_analysis_job_messages (job_id, ordinal, chat_id, message_id) " +
      "SELECT ?, ROW_NUMBER() OVER (ORDER BY selected.message_date ASC, selected.message_id ASC)::integer, " +
      "selected.chat_id, selected.message_id " +
      "FROM (SELECT chat_id, message_id, message_date FROM messages " +
      "WHERE chat_id = ? AND message_id < ? " +
      "ORDER BY message_date DESC, message_id DESC" + sourceSelection + ") AS selected " +
      "ORDER BY selected.message_date ASC, selected.message_id ASC"
    ).bind(...sourceParams).run();

    const count = await tx.prepare(
      "SELECT COUNT(*)::integer AS message_count FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(id).first();

    await tx.prepare(
      "UPDATE history_analysis_jobs SET message_count = ?, updated_at = NOW() WHERE id = ?"
    ).bind(Number(count?.message_count || 0), id).run();

    return {
      id,
      status: "queued",
      execution_generation: 1,
      processing_lock_token: processingLockToken,
      message_count: Number(count?.message_count || 0),
      analysis_mode: analysisMode === "topic_catalog" ? "topic_catalog" : "full_report",
      duplicate: false,
    };
  });
}

export async function scheduleHistoryAnalysisWorkflowStartRetry(db, jobId, executionToken, executionGeneration) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const owner = await tx.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ? " +
      "AND lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint"
    ).bind(executionToken).first();
    if (owner?.token !== executionToken) return null;
    return tx.prepare(
      "UPDATE history_analysis_jobs SET " +
      "workflow_start_attempts = workflow_start_attempts + 1, " +
      "workflow_start_next_attempt_at = LEAST(NOW() + " +
      "CASE workflow_start_attempts " +
      "WHEN 0 THEN INTERVAL '5 seconds' " +
      "WHEN 1 THEN INTERVAL '10 seconds' " +
      "WHEN 2 THEN INTERVAL '20 seconds' " +
      "WHEN 3 THEN INTERVAL '30 seconds' " +
      "WHEN 4 THEN INTERVAL '45 seconds' " +
      "ELSE INTERVAL '60 seconds' END, " +
      "CASE WHEN status IN ('completed', 'sending') THEN delivery_deadline_at ELSE processing_deadline_at END) " +
      "WHERE id = ? AND processing_lock_token = ? AND execution_generation = ? " +
      "AND workflow_run_id IS NULL " +
      "AND ((status IN ('queued', 'running') AND processing_deadline_at > NOW()) " +
      "OR (status IN ('completed', 'sending') AND delivery_deadline_at > NOW())) " +
      "RETURNING workflow_start_attempts, workflow_start_next_attempt_at"
    ).bind(jobId, executionToken, Number(executionGeneration)).first();
  });
}
export async function recordHistoryAnalysisWorkflowRun(db, jobId, runId, executionToken, executionGeneration) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const owner = await tx.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ? " +
      "AND lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint"
    ).bind(executionToken).first();
    if (owner?.token !== executionToken) return false;
    const recorded = await tx.prepare(
      "UPDATE history_analysis_jobs SET workflow_run_id = ?, updated_at = NOW() " +
      "WHERE id = ? AND processing_lock_token = ? AND execution_generation = ? RETURNING id"
    ).bind(String(runId || ""), jobId, executionToken, Number(executionGeneration)).first();
    return Boolean(recorded?.id);
  });
}
export async function failHistoryAnalysisStart(db, jobId, executionToken, executionGeneration) {
  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const owner = await tx.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ? " +
      "AND lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint"
    ).bind(executionToken).first();
    if (owner?.token !== executionToken) return;
    const failed = await tx.prepare(
      "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'workflow_start_failed', " +
      "result_text = NULL, question = '', topic_catalog = NULL, topic_catalog_expires_at = NULL, " +
      "processing_lock_token = NULL, updated_at = NOW() " +
      "WHERE id = ? AND processing_lock_token = ? AND execution_generation = ? AND status = 'queued' RETURNING id"
    ).bind(jobId, executionToken, Number(executionGeneration)).first();
    if (!failed?.id) return;
    await tx.prepare("SELECT set_config('mib.skip_history_job_invalidation', 'on', true)").run();
    await tx.prepare("DELETE FROM history_analysis_job_messages WHERE job_id = ?").bind(jobId).run();
  });
}


export async function saveHistoryTopicSelection(db, {
  chatId,
  requesterUserId,
  jobId,
  topicNumber,
}) {
  if (chatId == null || requesterUserId == null || !jobId) return false;
  const number = Number(topicNumber);
  if (!Number.isSafeInteger(number) || number < 1 || number > 12) return false;

  const saved = await db.prepare(
    "INSERT INTO history_analysis_topic_selections " +
    "(chat_id, requester_user_id, job_id, topic_number, expires_at) " +
    "SELECT job.chat_id, ?, job.id, ?, job.topic_catalog_expires_at " +
    "FROM history_analysis_jobs AS job " +
    "WHERE job.id = ? AND job.chat_id = ? AND job.status = 'sent' " +
    "AND job.topic_catalog IS NOT NULL AND job.topic_catalog_expires_at > NOW() " +
    "AND CASE WHEN jsonb_typeof(job.topic_catalog->'topics') = 'array' " +
    "THEN jsonb_array_length(job.topic_catalog->'topics') >= ? ELSE FALSE END " +
    "ON CONFLICT (chat_id, requester_user_id) DO UPDATE SET " +
    "job_id = EXCLUDED.job_id, topic_number = EXCLUDED.topic_number, " +
    "selected_at = NOW(), expires_at = EXCLUDED.expires_at " +
    "RETURNING job_id"
  ).bind(requesterUserId, number, jobId, chatId, number).first();
  return Boolean(saved?.job_id);
}

export async function findActiveHistoryTopicSelectionSession(db, {
  chatId,
  requesterUserId,
}) {
  if (chatId == null || requesterUserId == null) return null;
  return db.prepare(
    "SELECT job.id, job.chat_id::text AS chat_id, job.requester_user_id, job.message_count, " +
    "job.topic_catalog, job.topic_catalog_expires_at, job.created_at, " +
    "selection.topic_number AS selected_topic_number " +
    "FROM history_analysis_topic_selections AS selection " +
    "JOIN history_analysis_jobs AS job ON job.id = selection.job_id AND job.chat_id = selection.chat_id " +
    "WHERE selection.chat_id = ? AND selection.requester_user_id = ? " +
    "AND selection.expires_at > NOW() AND job.status = 'sent' " +
    "AND job.topic_catalog IS NOT NULL AND job.topic_catalog_expires_at > NOW() " +
    "ORDER BY selection.selected_at DESC LIMIT 1"
  ).bind(chatId, requesterUserId).first();
}

export async function findHistoryTopicSelectionSession(db, {
  chatId,
  requesterUserId,
  replyToMessageId = null,
}) {
  if (chatId == null) return null;
  if (replyToMessageId == null && requesterUserId == null) return null;
  return db.prepare(
    "SELECT job.id, job.chat_id, job.requester_user_id, job.message_count, job.topic_catalog, " +
    "job.topic_catalog_expires_at, job.created_at " +
    "FROM history_analysis_jobs AS job " +
    "WHERE job.chat_id = ? AND job.status = 'sent' " +
    "AND job.topic_catalog IS NOT NULL AND job.topic_catalog_expires_at > NOW() " +
    "AND ((?::bigint IS NOT NULL AND EXISTS (" +
    "SELECT 1 FROM history_analysis_job_deliveries AS delivery " +
    "WHERE delivery.job_id = job.id AND delivery.telegram_message_id = ?)) " +
    "OR (?::bigint IS NULL AND job.requester_user_id = ?)) " +
    "ORDER BY job.created_at DESC, job.id DESC LIMIT 1"
  ).bind(
    chatId,
    replyToMessageId,
    replyToMessageId,
    replyToMessageId,
    requesterUserId,
  ).first();
}
