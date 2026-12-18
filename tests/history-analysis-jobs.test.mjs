import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { createHistoryAnalysisJob } from "../src/history-analysis-jobs.js";

const databaseUrl = process.env.DATABASE_URL;

test("durable history jobs snapshot source IDs and invalidate summaries when retained messages expire", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000456;
  const userId = 9000000000456;
  const jobIdMessage = 102;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();

    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'History job test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_job_tester', 'History')"
    ).bind(userId).run();

    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 101, ?, 'user', NOW() - INTERVAL '1 minute', 'Source message', 'text'), " +
      "(?, 102, ?, 'user', NOW(), 'Analysis request', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: jobIdMessage,
      requesterUserId: userId,
      question: "Проанализируй всю историю чата",
      isCreator: true,
    });
    jobId = created.id;
    assert.equal(created.duplicate, false);
    assert.equal(created.message_count, 1);

    const duplicate = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: jobIdMessage,
      requesterUserId: userId,
      question: "Проанализируй всю историю чата",
      isCreator: true,
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.id, jobId);

    await db.prepare(
      "INSERT INTO history_analysis_job_summaries " +
      "(job_id, level, item_index, message_ids, source_parts, summary) " +
      "VALUES (?, 0, 0, '[\"101\"]'::jsonb, '[{\"messageId\":\"101\",\"partIndex\":1}]'::jsonb, 'Temporary summary')"
    ).bind(jobId).run();

    await db.prepare("DELETE FROM messages WHERE chat_id = ? AND message_id = 101")
      .bind(chatId).run();

    const job = await db.prepare(
      "SELECT status, error_code, result_text FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(job.status, "failed");
    assert.equal(job.error_code, "source_history_changed");
    assert.equal(job.result_text, null);

    const summaries = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM history_analysis_job_summaries WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(Number(summaries.count), 0);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});
