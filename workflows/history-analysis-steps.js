import { FatalError } from "workflow";
import { getDatabase } from "../src/vercel-runtime.js";
import { runChatModel } from "../src/ai-runtime.js";
import { shouldBlockOutgoingAnswer } from "../src/output-guard.js";
import {
  buildHistoryEvidenceQuotes,
  chunkHistoryRowsWithMetadata,
  extractHistoryMessageIds,
  formatHistoryChunkFromRows,
  reduceHistorySummaryGroup,
  summarizeHistoryChunk,
  synthesizeHistorySummaries,
} from "../src/history-analysis.js";
import { sendTelegramMessage } from "../src/telegram.js";

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
  })[char]);
}

async function getJob(db, jobId) {
  return db.prepare("SELECT * FROM history_analysis_jobs WHERE id = ?").bind(jobId).first();
}

async function requireRunningJob(db, jobId) {
  const job = await getJob(db, jobId);
  if (!job) throw new FatalError("History analysis job not found");
  if (job.status !== "running") throw new FatalError("History analysis job is no longer active");
  return job;
}

async function loadSnapshotRows(db, jobId, messageIds = null) {
  const filter = Array.isArray(messageIds) && messageIds.length
    ? "AND jm.message_id = ANY(?::bigint[])"
    : "";
  const statement = db.prepare(
    "SELECT m.message_id, m.message_date, m.text, m.sender_type, " +
    "u.username, u.first_name, u.last_name " +
    "FROM history_analysis_job_messages jm " +
    "JOIN messages m ON m.chat_id = jm.chat_id AND m.message_id = jm.message_id " +
    "LEFT JOIN users u ON u.user_id = m.user_id " +
    "WHERE jm.job_id = ? " + filter +
    "ORDER BY jm.ordinal ASC"
  );
  return filter
    ? statement.bind(jobId, messageIds).all()
    : statement.bind(jobId).all();
}

export async function prepareHistoryJobStep(jobId) {
  "use step";
  const db = await getDatabase(process.env);
  const initialJob = await getJob(db, jobId);
  if (!initialJob) throw new FatalError("History analysis job not found");

  const prepared = await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(initialJob.chat_id).run();
    const job = await getJob(tx, jobId);
    if (!job || !["queued", "running"].includes(job.status)) {
      return { error: "History analysis job is no longer active" };
    }
    if (job.status === "queued") {
      await tx.prepare(
        "UPDATE history_analysis_jobs SET status = 'running', updated_at = NOW() " +
        "WHERE id = ? AND status = 'queued'"
      ).bind(jobId).run();
    }

    const snapshot = await loadSnapshotRows(tx, jobId);
    const rows = snapshot.results || [];
    if (rows.length !== Number(job.message_count)) {
      await tx.prepare(
        "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'source_history_changed', " +
        "question = '', updated_at = NOW() WHERE id = ?"
      ).bind(jobId).run();
      await tx.prepare("DELETE FROM history_analysis_job_summaries WHERE job_id = ?").bind(jobId).run();
      return { error: "History source snapshot changed before analysis" };
    }
    if (!rows.length) {
      await tx.prepare(
        "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'empty_history', " +
        "question = '', updated_at = NOW() WHERE id = ?"
      ).bind(jobId).run();
      return { error: "There are no retained messages to analyze" };
    }

    const chunks = chunkHistoryRowsWithMetadata(rows);
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index];
      await tx.prepare(
        "INSERT INTO history_analysis_job_summaries " +
        "(job_id, level, item_index, message_ids, source_parts, summary) " +
        "VALUES (?, 0, ?, ?::jsonb, ?::jsonb, NULL) " +
        "ON CONFLICT(job_id, level, item_index) DO NOTHING"
      ).bind(
        jobId,
        index,
        JSON.stringify(chunk.messageIds),
        JSON.stringify(chunk.sourceParts),
      ).run();
    }
    await tx.prepare(
      "UPDATE history_analysis_jobs SET chunk_count = ?, updated_at = NOW() WHERE id = ?"
    ).bind(chunks.length, jobId).run();

    return { chunkCount: chunks.length, messageCount: rows.length };
  });

  if (prepared.error) throw new FatalError(prepared.error);
  return prepared;
}
export async function processHistoryChunkStep(jobId, chunkIndex) {
  "use step";
  const db = await getDatabase(process.env);
  const job = await requireRunningJob(db, jobId);
  const chunk = await db.prepare(
    "SELECT message_ids, source_parts, summary FROM history_analysis_job_summaries " +
    "WHERE job_id = ? AND level = 0 AND item_index = ?"
  ).bind(jobId, chunkIndex).first();
  if (!chunk) throw new FatalError("History analysis chunk was not prepared");
  if (chunk.summary) return;

  const messageIds = Array.isArray(chunk.message_ids) ? chunk.message_ids : [];
  const sourceParts = Array.isArray(chunk.source_parts) ? chunk.source_parts : [];
  const snapshot = await loadSnapshotRows(db, jobId, messageIds);
  const rows = snapshot.results || [];
  if (rows.length !== messageIds.length) {
    throw new FatalError("History source messages expired during analysis");
  }

  const transcript = formatHistoryChunkFromRows(rows, sourceParts);
  if (!transcript) throw new FatalError("History analysis chunk is empty");
  const result = await summarizeHistoryChunk({
    env: process.env,
    transcript,
    question: job.question,
    chunkIndex,
    chunkCount: Number(job.chunk_count),
    messageIds,
    modelRunner: runChatModel,
  });

  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(job.chat_id).run();
    const currentJob = await getJob(tx, jobId);
    if (currentJob?.status !== "running") {
      throw new FatalError("History analysis job was invalidated during chunk processing");
    }
    const currentSnapshot = await loadSnapshotRows(tx, jobId, messageIds);
    if ((currentSnapshot.results || []).length !== messageIds.length) {
      throw new FatalError("History source messages expired during chunk processing");
    }
    await tx.prepare(
      "UPDATE history_analysis_job_summaries " +
      "SET summary = ?, message_ids = ?::jsonb, updated_at = NOW() " +
      "WHERE job_id = ? AND level = 0 AND item_index = ? AND summary IS NULL"
    ).bind(
      result.summary,
      JSON.stringify(result.messageIds),
      jobId,
      chunkIndex,
    ).run();
  });
}

export async function reduceHistoryGroupStep(jobId, level, groupIndex, previousCount) {
  "use step";
  const db = await getDatabase(process.env);
  const job = await requireRunningJob(db, jobId);
  const existing = await db.prepare(
    "SELECT summary FROM history_analysis_job_summaries " +
    "WHERE job_id = ? AND level = ? AND item_index = ?"
  ).bind(jobId, level, groupIndex).first();
  if (existing?.summary) return;

  const summariesResult = await db.prepare(
    "SELECT summary FROM history_analysis_job_summaries " +
    "WHERE job_id = ? AND level = ? ORDER BY item_index ASC"
  ).bind(jobId, level - 1).all();
  const allSummaries = (summariesResult.results || []).map(row => row.summary).filter(Boolean);
  if (allSummaries.length !== Number(previousCount)) {
    throw new FatalError("History reduction inputs are incomplete");
  }

  const batch = allSummaries.slice(groupIndex * 5, groupIndex * 5 + 5);
  if (!batch.length) throw new FatalError("History reduction group is empty");
  const result = await reduceHistorySummaryGroup({
    env: process.env,
    question: job.question,
    summaries: batch,
    level,
    batchIndex: groupIndex + 1,
    batchCount: Math.ceil(previousCount / 5),
    modelRunner: runChatModel,
  });

  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(job.chat_id).run();
    const currentJob = await getJob(tx, jobId);
    if (currentJob?.status !== "running") {
      throw new FatalError("History analysis job was invalidated during reduction");
    }
    const snapshotCount = await tx.prepare(
      "SELECT COUNT(*)::integer AS count FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(jobId).first();
    if (Number(snapshotCount?.count || 0) !== Number(currentJob.message_count)) {
      throw new FatalError("History source messages expired during reduction");
    }
    await tx.prepare(
      "INSERT INTO history_analysis_job_summaries " +
      "(job_id, level, item_index, message_ids, source_parts, summary) " +
      "VALUES (?, ?, ?, ?::jsonb, '[]'::jsonb, ?) " +
      "ON CONFLICT(job_id, level, item_index) DO UPDATE SET " +
      "message_ids = excluded.message_ids, summary = COALESCE(history_analysis_job_summaries.summary, excluded.summary), " +
      "updated_at = NOW()"
    ).bind(jobId, level, groupIndex, JSON.stringify(result.messageIds), result.summary).run();
  });
}

export async function finalizeHistoryJobStep(jobId, finalLevel, finalCount) {
  "use step";
  const db = await getDatabase(process.env);
  const existingJob = await getJob(db, jobId);
  if (existingJob?.status === "sent" || (existingJob?.status === "completed" && existingJob.result_text)) return;
  const job = await requireRunningJob(db, jobId);

  const snapshotCount = await db.prepare(
    "SELECT COUNT(*)::integer AS count FROM history_analysis_job_messages WHERE job_id = ?"
  ).bind(jobId).first();
  if (Number(snapshotCount?.count || 0) !== Number(job.message_count)) {
    throw new FatalError("History source messages expired before final synthesis");
  }

  const summaryResult = await db.prepare(
    "SELECT summary FROM history_analysis_job_summaries " +
    "WHERE job_id = ? AND level = ? ORDER BY item_index ASC"
  ).bind(jobId, finalLevel).all();
  const summaries = (summaryResult.results || []).map(row => row.summary).filter(Boolean);
  if (summaries.length !== Number(finalCount) || summaries.length > 5) {
    throw new FatalError("Final history summaries are incomplete");
  }

  const rawAnswer = await synthesizeHistorySummaries({
    env: process.env,
    question: job.question,
    summaries,
    messageCount: Number(job.message_count),
    isCreator: Boolean(job.is_creator),
    modelRunner: runChatModel,
  });
  const checkedAnswer = !rawAnswer || rawAnswer.length > 12000 ||
    shouldBlockOutgoingAnswer(rawAnswer, { isCreator: Boolean(job.is_creator) })
    ? "Кажется, в этом ответе есть информация, которую нельзя передавать. Попробую оставить эту часть за кадром. 🖤"
    : rawAnswer;

  const evidenceIds = extractHistoryMessageIds(checkedAnswer).slice(0, 6);
  let evidenceRows = [];
  if (evidenceIds.length) {
    const result = await loadSnapshotRows(db, jobId, evidenceIds);
    evidenceRows = result.results || [];
  }
  const evidence = buildHistoryEvidenceQuotes(checkedAnswer, evidenceRows);
  const formatted = [
    "🖤 <b>Анализ доступной истории</b>",
    "Проанализировано сообщений: " + Number(job.message_count) + ".",
    "Последовательных фрагментов: " + Number(job.chunk_count) + ".",
    "",
    escapeHtml(checkedAnswer),
    ...(evidence.length ? [
      "",
      "<b>Подтверждающие сообщения</b>",
      ...evidence.map(source =>
        "<b>#" + escapeHtml(source.messageId) + " · " + escapeHtml(source.author) +
        (source.timestamp ? " · " + escapeHtml(source.timestamp.slice(0, 16).replace("T", " ")) + " UTC" : "") +
        "</b>\n“" + escapeHtml(source.quote) + "”"
      ),
    ] : []),
  ].join("\n");

  await db.prepare(
    "UPDATE history_analysis_jobs SET status = 'completed', result_text = ?, " +
    "reduction_levels = ?, completed_at = NOW(), updated_at = NOW() " +
    "WHERE id = ? AND status = 'running'"
  ).bind(formatted, Number(finalLevel), jobId).run();
}

export async function sendHistoryJobResultStep(jobId) {
  "use step";
  const db = await getDatabase(process.env);
  const claim = await db.prepare(
    "UPDATE history_analysis_jobs SET status = 'sending', send_claimed_at = NOW(), updated_at = NOW() " +
    "WHERE id = ? AND message_count = (" +
    "SELECT COUNT(*)::integer FROM history_analysis_job_messages WHERE job_id = history_analysis_jobs.id) " +
    "AND (status = 'completed' OR " +
    "(status = 'sending' AND send_claimed_at < NOW() - INTERVAL '5 minutes')) " +
    "RETURNING chat_id, request_message_id, result_text"
  ).bind(jobId).first();
  if (!claim?.result_text) return;

  // Retention may invalidate a claimed report between the claim and delivery.
  const deliveryState = await db.prepare(
    "SELECT status, message_count = (" +
    "SELECT COUNT(*)::integer FROM history_analysis_job_messages WHERE job_id = history_analysis_jobs.id) " +
    "AS snapshot_intact FROM history_analysis_jobs WHERE id = ?"
  ).bind(jobId).first();
  if (deliveryState?.status !== "sending" || deliveryState.snapshot_intact !== true) return;

  try {
    await sendTelegramMessage({ ...process.env, DB: db }, claim.chat_id, claim.result_text, claim.request_message_id, { skipHistoryJobInvalidationForJobId: jobId });
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'sent', result_text = NULL, question = '', send_claimed_at = NULL, " +
      "error_code = NULL, updated_at = NOW() WHERE id = ? AND " +
      "(status = 'sending' OR (status = 'failed' AND error_code = 'source_history_changed'))"
    ).bind(jobId).run();
    await db.transaction(async tx => {
      await tx.prepare(
        "DELETE FROM history_analysis_job_summaries WHERE job_id = ?"
      ).bind(jobId).run();
      await tx.prepare(
        "SELECT set_config('mib.skip_history_job_invalidation', 'on', true)"
      ).run();
      await tx.prepare(
        "DELETE FROM history_analysis_job_messages WHERE job_id = ?"
      ).bind(jobId).run();
    });
  } catch (error) {
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'completed', send_claimed_at = NULL, updated_at = NOW() " +
      "WHERE id = ? AND status = 'sending'"
    ).bind(jobId).run().catch(() => {});
    throw error;
  }
}

export async function markHistoryJobFailedStep(jobId) {
  "use step";
  const db = await getDatabase(process.env);
  await db.prepare(
    "UPDATE history_analysis_jobs SET status = 'failed', " +
    "error_code = CASE WHEN error_code IS NULL OR error_code = '' THEN 'workflow_failed' ELSE error_code END, " +
    "result_text = NULL, question = '', send_claimed_at = NULL, updated_at = NOW() " +
    "WHERE id = ? AND status NOT IN ('sent', 'failed')"
  ).bind(jobId).run();
  await db.prepare(
    "DELETE FROM history_analysis_job_summaries WHERE job_id = ?"
  ).bind(jobId).run();
}

export async function notifyHistoryJobFailureStep(jobId) {
  "use step";
  const db = await getDatabase(process.env);
  const job = await db.prepare(
    "SELECT chat_id, request_message_id, error_code FROM history_analysis_jobs " +
    "WHERE id = ? AND status = 'failed' AND (error_code IS NULL OR error_code NOT LIKE '%_notified')"
  ).bind(jobId).first();
  if (!job) return;

  const message = job.error_code === "source_history_changed"
    ? "За время анализа часть исходных сообщений исчезла из сохранённой истории. Запусти анализ ещё раз — я возьму актуальную версию. 🖤"
    : "Не удалось завершить полный анализ истории из-за технического сбоя. Попробуй повторить запрос. 🖤";
  await sendTelegramMessage({ ...process.env, DB: db }, job.chat_id, message, job.request_message_id);
  await db.prepare(
    "UPDATE history_analysis_jobs SET error_code = COALESCE(error_code, 'workflow_failed') || '_notified', " +
    "updated_at = NOW() WHERE id = ? AND status = 'failed'"
  ).bind(jobId).run();
  await db.transaction(async tx => {
    await tx.prepare(
      "SELECT set_config('mib.skip_history_job_invalidation', 'on', true)"
    ).run();
    await tx.prepare(
      "DELETE FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(jobId).run();
  });
}
