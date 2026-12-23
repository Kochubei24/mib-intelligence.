import { FatalError, RetryableError } from "workflow";
import { getDatabase } from "../src/vercel-runtime.js";
import { runChatModel } from "../src/ai-runtime.js";
import { getOutgoingAnswerBlockReason, mayExposeCreatorOnlyDetails } from "../src/output-guard.js";
import {
  buildHistoryEvidenceQuotes,
  chunkHistoryRowsWithMetadata,
  extractHistoryMessageIds,
  formatHistoryChunkFromRows,
  reduceHistorySummaryGroup,
  summarizeHistoryChunk,
  synthesizeHistorySummaries,
  summarizeHistoryTopicsChunk,
  reduceHistoryTopicSummaryGroup,
  synthesizeHistoryTopicCatalog,
  formatHistoryTopicCatalog,
} from "../src/history-analysis.js";
import { sendTelegramMessagePart, splitTelegramHtmlMessage } from "../src/telegram.js";
import { reportCreatorDiagnostic } from "../src/creator-diagnostics.js";
import { enforceMessageRetention } from "../src/message-memory.js";
import { processPendingHistoryJobFailureNotifications } from "../src/history-analysis-notifications.js";
import { PROCESSING_LOCK_TTL_MS, extendHistoryJobProcessingLockForRetry, hasActiveHistoryJobProcessingLock, hasCurrentHistoryJobExecutionIdentity, renewHistoryJobProcessingLock } from "../src/processing-lock.js";

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
  })[char]);
}

async function releaseHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration) {
  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const job = await tx.prepare(
      "SELECT id FROM history_analysis_jobs WHERE id = ? AND processing_lock_token = ? " +
      "AND execution_generation = ? FOR UPDATE"
    ).bind(jobId, executionToken, Number(executionGeneration)).first();
    if (!job) return;
    const currentLock = await tx.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ?"
    ).bind(executionToken).first();
    if (currentLock?.token !== executionToken) return;
    await tx.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(executionToken).run();
    await tx.prepare(
      "UPDATE history_analysis_jobs SET processing_lock_token = NULL WHERE id = ? " +
      "AND processing_lock_token = ? AND execution_generation = ?"
    ).bind(jobId, executionToken, Number(executionGeneration)).run();
  });
}

async function getJob(db, jobId) {
  return db.prepare("SELECT * FROM history_analysis_jobs WHERE id = ?").bind(jobId).first();
}

async function requireActiveHistoryProcessingLock(tx, jobId, executionToken, executionGeneration) {
  if (!await hasActiveHistoryJobProcessingLock(tx, jobId, executionToken, executionGeneration)) {
    throw new FatalError("History analysis Workflow no longer owns the global MIB processing lock");
  }
}

function remainingDeadlineMs(deadlineAt) {
  if (!deadlineAt) return 0;
  return new Date(deadlineAt).getTime() - Date.now();
}

function requireHistoryProcessingTime(job) {
  const remaining = remainingDeadlineMs(job?.processing_deadline_at);
  if (remaining <= 0) throw new FatalError("History analysis processing deadline expired");
  return remaining;
}

function requireHistoryDeliveryTime(job) {
  const remaining = remainingDeadlineMs(job?.delivery_deadline_at);
  if (remaining <= 0) throw new FatalError("History analysis delivery deadline expired");
  return remaining;
}

function createDeadlineBoundModelRunner(job) {
  return (env, input) => runChatModel(env, input, {
    timeoutMs: requireHistoryProcessingTime(job),
    stage: "history_analysis",
    provider: "gemini",
  });
}

async function requireRunningJob(db, jobId, executionToken, executionGeneration) {
  const job = await getJob(db, jobId);
  if (!job) throw new FatalError("History analysis job not found");
  if (job.processing_lock_token !== executionToken ||
      Number(job.execution_generation) !== Number(executionGeneration)) {
    throw new FatalError("History analysis Workflow execution generation is stale");
  }
  if (job.status !== "running") throw new FatalError("History analysis job is no longer active");
  requireHistoryProcessingTime(job);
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

export async function prepareHistoryJobStep(jobId, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  await renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
  const initialJob = await getJob(db, jobId);
  if (!initialJob) throw new FatalError("History analysis job not found");

  const prepared = await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(initialJob.chat_id).run();
    const job = await getJob(tx, jobId);
    if (!job || !["queued", "running", "completed", "sending"].includes(job.status)) {
      return { error: "History analysis job is no longer active" };
    }
    await requireActiveHistoryProcessingLock(tx, jobId, executionToken, executionGeneration);
    if (["completed", "sending"].includes(job.status)) {
      return { chunkCount: 0, messageCount: Number(job.message_count), deliveryOnly: true };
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
export async function processHistoryChunkStep(jobId, chunkIndex, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  await renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
  const job = await requireRunningJob(db, jobId, executionToken, executionGeneration);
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
  const modelRunner = createDeadlineBoundModelRunner(job);
  const result = job.analysis_mode === "topic_catalog"
    ? await summarizeHistoryTopicsChunk({
      env: process.env,
      transcript,
      question: job.question,
      chunkIndex,
      chunkCount: Number(job.chunk_count),
      messageIds,
      modelRunner,
    })
    : await summarizeHistoryChunk({
      env: process.env,
      transcript,
      question: job.question,
      chunkIndex,
      chunkCount: Number(job.chunk_count),
      messageIds,
      modelRunner,
    });

  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(job.chat_id).run();
    const currentJob = await getJob(tx, jobId);
    if (currentJob?.status !== "running") {
      throw new FatalError("History analysis job was invalidated during chunk processing");
    }
    requireHistoryProcessingTime(currentJob);
    await requireActiveHistoryProcessingLock(tx, jobId, executionToken, executionGeneration);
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

export async function reduceHistoryGroupStep(jobId, level, groupIndex, previousCount, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  await renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
  const job = await requireRunningJob(db, jobId, executionToken, executionGeneration);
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
  const modelRunner = createDeadlineBoundModelRunner(job);
  const result = job.analysis_mode === "topic_catalog"
    ? await reduceHistoryTopicSummaryGroup({
      env: process.env,
      question: job.question,
      summaries: batch,
      level,
      batchIndex: groupIndex + 1,
      batchCount: Math.ceil(previousCount / 5),
      modelRunner,
    })
    : await reduceHistorySummaryGroup({
      env: process.env,
      question: job.question,
      summaries: batch,
      level,
      batchIndex: groupIndex + 1,
      batchCount: Math.ceil(previousCount / 5),
      modelRunner,
    });

  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(job.chat_id).run();
    const currentJob = await getJob(tx, jobId);
    if (currentJob?.status !== "running") {
      throw new FatalError("History analysis job was invalidated during reduction");
    }
    requireHistoryProcessingTime(currentJob);
    await requireActiveHistoryProcessingLock(tx, jobId, executionToken, executionGeneration);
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

export async function finalizeHistoryJobStep(jobId, finalLevel, finalCount, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  await renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
  const existingJob = await getJob(db, jobId);
  if (existingJob?.status === "sent" || (existingJob?.status === "completed" && existingJob.result_text)) return;
  const job = await requireRunningJob(db, jobId, executionToken, executionGeneration);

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

  const modelRunner = createDeadlineBoundModelRunner(job);
  let topicCatalog = null;
  const rawAnswer = job.analysis_mode === "topic_catalog"
    ? JSON.stringify(topicCatalog = await synthesizeHistoryTopicCatalog({
      env: process.env,
      question: job.question,
      summaries,
      messageCount: Number(job.message_count),
      modelRunner,
    }))
    : await synthesizeHistorySummaries({
      env: process.env,
      question: job.question,
      summaries,
      messageCount: Number(job.message_count),
      isCreator: Boolean(job.is_creator),
      modelRunner,
    });
  const answerBlockReason = !rawAnswer
    ? "empty_output"
    : (job.analysis_mode !== "topic_catalog" && rawAnswer.length > 12000)
      ? "answer_too_long"
      : getOutgoingAnswerBlockReason(rawAnswer, {
      isCreator: mayExposeCreatorOnlyDetails({
        analysisMode: job.analysis_mode,
        isCreator: Boolean(job.is_creator),
      }),
    });
  if (answerBlockReason) {
    // Log only a reason code and length; never log model-generated content.
    console.warn("[MIB] History report was withheld by the output check:", {
      jobId,
      reason: answerBlockReason,
      isCreator: Boolean(job.is_creator),
      outputCharacters: String(rawAnswer || "").length,
    });
  }
  if (answerBlockReason) topicCatalog = null;
  const checkedAnswer = answerBlockReason
    ? "Не удалось безопасно подготовить аналитический ответ. Попробуй сузить запрос. 🖤"
    : rawAnswer;

  let formatted;
  if (topicCatalog) {
    formatted = formatHistoryTopicCatalog(topicCatalog, Number(job.message_count));
  } else {
    const evidenceIds = extractHistoryMessageIds(checkedAnswer).slice(0, 6);
    let evidenceRows = [];
    if (evidenceIds.length) {
      const result = await loadSnapshotRows(db, jobId, evidenceIds);
      evidenceRows = result.results || [];
    }
    const evidence = buildHistoryEvidenceQuotes(checkedAnswer, evidenceRows);
    formatted = [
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
  }

  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(job.chat_id).run();
    const currentJob = await getJob(tx, jobId);
    if (currentJob?.status !== "running") {
      throw new FatalError("History analysis job was invalidated during final synthesis");
    }
    requireHistoryProcessingTime(currentJob);
    await requireActiveHistoryProcessingLock(tx, jobId, executionToken, executionGeneration);
    const completed = await tx.prepare(
      "UPDATE history_analysis_jobs SET status = 'completed', result_text = ?, topic_catalog = ?::jsonb, " +
      "topic_catalog_expires_at = NULL, reduction_levels = ?, completed_at = NOW(), " +
      "delivery_deadline_at = COALESCE(delivery_deadline_at, NOW() + INTERVAL '30 seconds'), " +
      "updated_at = NOW() WHERE id = ? AND status = 'running' AND processing_deadline_at > NOW() RETURNING id"
    ).bind(formatted, topicCatalog ? JSON.stringify(topicCatalog) : null, Number(finalLevel), jobId).first();
    if (!completed?.id) throw new FatalError("History analysis job could not be finalized");

    // Transfer the same lock directly from the processing stage to the
    // delivery stage. Otherwise a report finalized near the processing
    // deadline could inherit a lease that expires before its 30-second
    // delivery window begins.
    const deliveryLease = await tx.prepare(
      "UPDATE mib_processing_lock AS lock SET lease_until = LEAST(?, " +
      "(EXTRACT(EPOCH FROM job.delivery_deadline_at) * 1000)::bigint) " +
      "FROM history_analysis_jobs AS job WHERE lock.id = 1 AND lock.token = ? " +
      "AND job.id = ? AND job.processing_lock_token = ? AND job.execution_generation = ? " +
      "AND job.status = 'completed' AND job.delivery_deadline_at > NOW() " +
      "AND lock.lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint RETURNING lock.token"
    ).bind(
      Date.now() + PROCESSING_LOCK_TTL_MS,
      executionToken,
      jobId,
      executionToken,
      Number(executionGeneration),
    ).first();
    if (deliveryLease?.token !== executionToken) {
      throw new FatalError("History analysis lost its processing lock while entering delivery");
    }
  });
}

export async function prepareHistoryJobDeliveryStep(jobId, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  await renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
  return db.transaction(async tx => {
    const initial = await getJob(tx, jobId);
    if (!initial || initial.status === "sent") return { partCount: 0, alreadySent: true };
    if (!["completed", "sending"].includes(initial.status) || !initial.result_text) {
      return { partCount: 0, inactive: true };
    }

    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(initial.chat_id).run();
    const job = await getJob(tx, jobId);
    if (!job || !["completed", "sending"].includes(job.status) || !job.result_text) {
      return { partCount: 0, inactive: true };
    }
    await requireActiveHistoryProcessingLock(tx, jobId, executionToken, executionGeneration);

    const snapshot = await tx.prepare(
      "SELECT COUNT(*)::integer AS count FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(jobId).first();
    if (Number(snapshot?.count || 0) !== Number(job.message_count)) {
      await tx.prepare(
        "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'source_history_changed', " +
        "result_text = NULL, question = '', topic_catalog = NULL, topic_catalog_expires_at = NULL, " +
        "send_claimed_at = NULL, updated_at = NOW() WHERE id = ?"
      ).bind(jobId).run();
      await tx.prepare("DELETE FROM history_analysis_job_summaries WHERE job_id = ?").bind(jobId).run();
      return { partCount: 0, invalidated: true };
    }

    const partCount = splitTelegramHtmlMessage(job.result_text).length;
    await tx.prepare(
      "UPDATE history_analysis_jobs SET status = 'sending', " +
      "delivery_part_count = COALESCE(delivery_part_count, ?), " +
      "delivery_deadline_at = COALESCE(delivery_deadline_at, NOW() + INTERVAL '30 seconds'), " +
      "send_claimed_at = COALESCE(send_claimed_at, NOW()), updated_at = NOW() WHERE id = ?"
    ).bind(partCount, jobId).run();

    const storedCount = Number(job.delivery_part_count || partCount);
    if (storedCount !== partCount) {
      throw new FatalError("History report changed after delivery was prepared");
    }
    return { partCount: storedCount };
  });
}

export async function sendHistoryJobResultPartStep(jobId, partIndex, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  await renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
  const claim = await db.transaction(async tx => {
    const initialJob = await getJob(tx, jobId);
    if (!initialJob || initialJob.status !== "sending" || !initialJob.result_text) {
      throw new FatalError("History report is no longer available for delivery");
    }

    // Serialize the source-snapshot check and lease renewal with retention.
    // Retention uses the same per-chat advisory lock before deleting old messages.
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(initialJob.chat_id).run();
    const job = await getJob(tx, jobId);
    if (!job || job.status !== "sending" || !job.result_text) {
      throw new FatalError("History report delivery was invalidated");
    }
    requireHistoryDeliveryTime(job);
    await requireActiveHistoryProcessingLock(tx, jobId, executionToken, executionGeneration);

    const existing = await tx.prepare(
      "SELECT telegram_message_id FROM history_analysis_job_deliveries " +
      "WHERE job_id = ? AND part_index = ?"
    ).bind(jobId, partIndex).first();
    if (existing) return { duplicate: true };

    const snapshot = await tx.prepare(
      "SELECT COUNT(*)::integer AS count FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(jobId).first();
    if (Number(snapshot?.count || 0) !== Number(job.message_count)) {
      throw new FatalError("History source snapshot changed before report delivery");
    }

    const parts = splitTelegramHtmlMessage(job.result_text);
    if (parts.length !== Number(job.delivery_part_count) || partIndex < 0 || partIndex >= parts.length) {
      throw new FatalError("History report delivery parts do not match the prepared report");
    }

    const renewedClaim = await tx.prepare(
      "UPDATE history_analysis_jobs SET send_claimed_at = NOW(), updated_at = NOW() " +
      "WHERE id = ? AND status = 'sending' RETURNING id"
    ).bind(jobId).first();
    if (!renewedClaim) throw new FatalError("History report delivery was invalidated");

    return {
      duplicate: false,
      chatId: job.chat_id,
      requestMessageId: job.request_message_id,
      processingLockToken: job.processing_lock_token,
      partCount: parts.length,
      deliveryDeadlineAt: job.delivery_deadline_at,
      part: parts[partIndex],
    };
  });

  if (claim.duplicate) return { delivered: true, duplicate: true };

  try {
    // Re-check the immutable owner and the absolute deadline immediately before sending.
    await renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
    const remainingMs = remainingDeadlineMs(claim.deliveryDeadlineAt);
    if (remainingMs <= 0) throw new FatalError("History analysis delivery deadline expired");
    await sendTelegramMessagePart(
      { ...process.env, DB: db },
      claim.chatId,
      claim.part,
      partIndex === 0 ? claim.requestMessageId : null,
      {
        skipHistoryJobInvalidationForJobId: jobId,
        historyDelivery: { jobId, partIndex, partCount: claim.partCount, processingLockToken: claim.processingLockToken },
        persistHistory: true,
        deferRetention: true,
        timeoutMs: remainingMs,
      },
    );
  } catch (error) {
    const retryAfter = Number(error?.retryAfterSeconds);
    if (Number.isSafeInteger(retryAfter) && retryAfter > 0) {
      // Workflow's default retry cadence is independent of Telegram's flood-control
      // deadline. Carry the server's explicit wait into the durable step scheduler.
      const retryAfterMs = (retryAfter + 1) * 1000;
      const remainingMs = remainingDeadlineMs(claim.deliveryDeadlineAt);
      if (remainingMs <= retryAfterMs) {
        throw new FatalError("Telegram retry_after exceeds the absolute history delivery deadline");
      }
      // The Workflow step may sleep longer than the normal 30-minute lock TTL.
      // Extend only the currently active job lease before yielding to the scheduler.
      await extendHistoryJobProcessingLockForRetry(db, jobId, executionToken, executionGeneration, retryAfterMs);
      throw new RetryableError(error.message || "Telegram rate limit", {
        retryAfter: retryAfterMs,
      });
    }
    throw error;
  }
  return { delivered: true, duplicate: false };
}

export async function completeHistoryJobDeliveryStep(jobId, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  await renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
  const outcome = await db.transaction(async tx => {
    const initialJob = await getJob(tx, jobId);
    if (!initialJob) throw new FatalError("History analysis job not found");
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended(?::text, 0))")
      .bind(initialJob.chat_id).run();

    const job = await getJob(tx, jobId);
    if (!job) throw new FatalError("History analysis job not found");
    if (job.status === "sent") return { sent: true, alreadySent: true, chatId: job.chat_id };
    if (job.status !== "sending") return { sent: false, inactive: true };
    requireHistoryDeliveryTime(job);
    await requireActiveHistoryProcessingLock(tx, jobId, executionToken, executionGeneration);

    const snapshot = await tx.prepare(
      "SELECT COUNT(*)::integer AS count FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(jobId).first();
    if (Number(snapshot?.count || 0) !== Number(job.message_count)) {
      await tx.prepare(
        "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'source_history_changed', " +
        "result_text = NULL, question = '', topic_catalog = NULL, topic_catalog_expires_at = NULL, " +
      "send_claimed_at = NULL, updated_at = NOW() " +
        "WHERE id = ? AND status = 'sending'"
      ).bind(jobId).run();
      await tx.prepare("DELETE FROM history_analysis_job_summaries WHERE job_id = ?").bind(jobId).run();
      return { sent: false, invalidated: true, chatId: job.chat_id };
    }

    const delivered = await tx.prepare(
      "SELECT COUNT(*)::integer AS count, MIN(part_count) AS min_count, MAX(part_count) AS max_count " +
      "FROM history_analysis_job_deliveries WHERE job_id = ?"
    ).bind(jobId).first();
    const expected = Number(job.delivery_part_count || 0);
    if (expected < 1 || Number(delivered?.count || 0) !== expected ||
        Number(delivered?.min_count || 0) !== expected || Number(delivered?.max_count || 0) !== expected) {
      throw new FatalError("History report delivery is incomplete");
    }

    const completed = await tx.prepare(
      "UPDATE history_analysis_jobs SET status = 'sent', result_text = NULL, question = '', " +
      "topic_catalog_expires_at = CASE WHEN analysis_mode = 'topic_catalog' AND topic_catalog IS NOT NULL " +
      "THEN NOW() + INTERVAL '2 hours' ELSE NULL END, " +
      "send_claimed_at = NULL, error_code = NULL, updated_at = NOW() " +
      "WHERE id = ? AND status = 'sending' RETURNING id"
    ).bind(jobId).first();
    if (!completed) return { sent: false, inactive: true, chatId: job.chat_id };
    await tx.prepare("DELETE FROM history_analysis_job_summaries WHERE job_id = ?").bind(jobId).run();
    await tx.prepare("DELETE FROM history_analysis_job_messages WHERE job_id = ?").bind(jobId).run();
    return { sent: true, chatId: job.chat_id };
  });

  // Keep the source snapshot intact until every report part has a durable delivery record.
  if (outcome.sent && !outcome.alreadySent && outcome.chatId != null) {
    await enforceMessageRetention(db, outcome.chatId, { force: true }).catch(error => {
      console.error("[MIB] Retention cleanup after history report delivery failed:", error);
    });
  }
  return { sent: outcome.sent, alreadySent: Boolean(outcome.alreadySent), inactive: Boolean(outcome.inactive) };
}

export async function markHistoryJobFailedStep(jobId, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  await db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    // The stage lease intentionally expires at the absolute deadline.
    // Still allow its current generation to terminalize after expiry, provided
    // no successor has already claimed the global lock and changed ownership.
    const current = await hasCurrentHistoryJobExecutionIdentity(tx, jobId, executionToken, executionGeneration);
    if (!current) return;
    const failed = await tx.prepare(
      "UPDATE history_analysis_jobs SET status = 'failed', " +
      "error_code = CASE WHEN error_code IS NULL OR error_code = '' THEN 'workflow_failed' ELSE error_code END, " +
      "result_text = NULL, question = '', topic_catalog = NULL, topic_catalog_expires_at = NULL, " +
      "send_claimed_at = NULL, updated_at = NOW() " +
      "WHERE id = ? AND processing_lock_token = ? AND execution_generation = ? " +
      "AND status NOT IN ('sent', 'failed') RETURNING id"
    ).bind(jobId, executionToken, Number(executionGeneration)).first();
    if (failed?.id) {
      await tx.prepare("DELETE FROM history_analysis_job_summaries WHERE job_id = ?").bind(jobId).run();
    }
  });
}

export async function reportHistoryJobFailureToCreatorStep(jobId, failure) {
  "use step";
  const db = await getDatabase(process.env);
  const job = await getJob(db, jobId);
  if (!job || job.status !== "failed") return { delivered: false, reason: "job_not_failed" };

  return reportCreatorDiagnostic(process.env, failure || new Error("History analysis failed"), {
    stage: "history-analysis-workflow",
    chatId: job.chat_id,
    chatType: Number(job.chat_id) < 0 ? "supergroup" : "private",
    requesterUserId: job.requester_user_id,
    messageId: job.request_message_id,
    updateId: job.telegram_update_id,
  });
}

export async function releaseHistoryJobProcessingLockStep(jobId, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  await releaseHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration);
}

export async function notifyHistoryJobFailureStep(jobId, executionToken, executionGeneration) {
  "use step";
  const db = await getDatabase(process.env);
  return processPendingHistoryJobFailureNotifications(db, process.env, {
    jobId,
    limit: 1,
  });
}
