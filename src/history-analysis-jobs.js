import { randomUUID } from "node:crypto";

export function historyAnalysisWorkflowHookToken(jobId) {
  return `mib-history-analysis:${String(jobId)}`;
}

export async function createHistoryAnalysisJob(db, {
  chatId,
  requestMessageId,
  requesterUserId,
  question,
  isCreator = false,
}) {
  const id = randomUUID();

  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))").bind(chatId).run();

    const staleJobs = await tx.prepare(
      "SELECT id FROM history_analysis_jobs " +
      "WHERE chat_id = ? AND status IN ('queued', 'running', 'completed', 'sending', 'failed', 'sent') " +
      "AND updated_at < NOW() - INTERVAL '1 day'"
    ).bind(chatId).all();
    const staleIds = (staleJobs.results || []).map(row => row.id);
    if (staleIds.length) {
      await tx.prepare(
        "UPDATE history_analysis_jobs SET " +
        "status = CASE WHEN status IN ('queued', 'running', 'completed', 'sending') THEN 'failed' ELSE status END, " +
        "error_code = CASE WHEN error_code IS NULL AND status IN ('queued', 'running', 'completed', 'sending') " +
        "THEN 'stale_job_expired' ELSE error_code END, " +
        "question = '', result_text = NULL, send_claimed_at = NULL, updated_at = NOW() " +
        "WHERE id = ANY(?::uuid[])"
      ).bind(staleIds).run();
      await tx.prepare(
        "DELETE FROM history_analysis_job_summaries WHERE job_id = ANY(?::uuid[])"
      ).bind(staleIds).run();
      await tx.prepare(
        "DELETE FROM history_analysis_job_deliveries WHERE job_id = ANY(?::uuid[])"
      ).bind(staleIds).run();
      await tx.prepare(
        "SELECT set_config('mib.skip_history_job_invalidation', 'on', true)"
      ).run();
      await tx.prepare(
        "DELETE FROM history_analysis_job_messages WHERE job_id = ANY(?::uuid[])"
      ).bind(staleIds).run();
    }

    const inserted = await tx.prepare(
      "INSERT INTO history_analysis_jobs " +
      "(id, chat_id, request_message_id, requester_user_id, question, is_creator, status) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'queued') " +
      "ON CONFLICT(chat_id, request_message_id) DO NOTHING " +
      "RETURNING id, status"
    ).bind(
      id,
      chatId,
      requestMessageId,
      requesterUserId ?? null,
      String(question || "").trim(),
      Boolean(isCreator),
    ).first();

    if (!inserted) {
      const existing = await tx.prepare(
        "SELECT id, status, message_count, chunk_count, workflow_run_id FROM history_analysis_jobs " +
        "WHERE chat_id = ? AND request_message_id = ?"
      ).bind(chatId, requestMessageId).first();
      return { ...(existing || {}), duplicate: true };
    }

    await tx.prepare(
      "INSERT INTO history_analysis_job_messages (job_id, ordinal, chat_id, message_id) " +
      "SELECT ?, ROW_NUMBER() OVER (ORDER BY message_date ASC, message_id ASC)::integer, chat_id, message_id " +
      "FROM messages WHERE chat_id = ? AND message_id <> ? " +
      "ORDER BY message_date ASC, message_id ASC"
    ).bind(id, chatId, requestMessageId).run();

    const count = await tx.prepare(
      "SELECT COUNT(*)::integer AS message_count FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(id).first();

    await tx.prepare(
      "UPDATE history_analysis_jobs SET message_count = ?, updated_at = NOW() WHERE id = ?"
    ).bind(Number(count?.message_count || 0), id).run();

    return {
      id,
      status: "queued",
      message_count: Number(count?.message_count || 0),
      duplicate: false,
    };
  });
}

export async function recordHistoryAnalysisWorkflowRun(db, jobId, runId) {
  await db.prepare(
    "UPDATE history_analysis_jobs SET workflow_run_id = ?, updated_at = NOW() WHERE id = ?"
  ).bind(String(runId || ""), jobId).run();
}

export async function failHistoryAnalysisStart(db, jobId) {
  await db.transaction(async tx => {
    await tx.prepare(
      "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'workflow_start_failed', " +
      "result_text = NULL, question = '', updated_at = NOW() WHERE id = ? AND status = 'queued'"
    ).bind(jobId).run();
    await tx.prepare(
      "SELECT set_config('mib.skip_history_job_invalidation', 'on', true)"
    ).run();
    await tx.prepare(
      "DELETE FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(jobId).run();
  });
}
