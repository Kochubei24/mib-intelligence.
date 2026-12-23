import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { claimTelegramUpdate } from "../src/telegram-update-receipts.js";
import { claimTelegramUpdateTask, failExpiredTelegramUpdateTasks } from "../src/telegram-update-tasks.js";
import { recoverPendingHistoryAnalysisWorkflowStarts, startHistoryAnalysisWorkflow } from "../src/history-analysis-workflow.js";
import { createHistoryAnalysisJob, findHistoryAnalysisJobForRequest, findHistoryTopicSelectionSession, saveHistoryTopicSelection, findActiveHistoryTopicSelectionSession, historyAnalysisWorkflowHookToken, pruneExpiredHistoryAnalysisJobs, scheduleHistoryAnalysisWorkflowStartRetry } from "../src/history-analysis-jobs.js";
import { processPendingHistoryJobFailureNotifications } from "../src/history-analysis-notifications.js";
import { acquireProcessingLock, claimHistoryJobProcessingLock, extendHistoryJobProcessingLockForRetry, getActiveHistoryJobProcessingIdentity, releaseProcessingLock } from "../src/processing-lock.js";

const databaseUrl = process.env.DATABASE_URL;

test("history workflow hook tokens are deterministic and scoped to an execution generation", () => {
  const jobId = "bcb190b3-bb3e-4e81-9749-9c2df7eca223";
  assert.equal(historyAnalysisWorkflowHookToken(jobId, 1), `mib-history-analysis:${jobId}:1`);
  assert.equal(historyAnalysisWorkflowHookToken(jobId, 1), historyAnalysisWorkflowHookToken(jobId, 1));
  assert.notEqual(historyAnalysisWorkflowHookToken(jobId, 1), historyAnalysisWorkflowHookToken(jobId, 2));
  assert.notEqual(historyAnalysisWorkflowHookToken(jobId, 1), historyAnalysisWorkflowHookToken("another-job", 1));
});

test("Workflow start retries stop at the job's absolute processing deadline", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000795;
  const updateId = 900000000000795;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Workflow start deadline test')"
    ).bind(chatId).run();
    const token = await acquireProcessingLock(db, "workflow-start-deadline-owner");
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId, commandName: "ask", processingDeadlineMs: 5 * 60 * 1000,
      processingLockToken: token, token: "workflow-start-deadline-task",
    })).claimed, true);
    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 795, question: "Analyze the full history",
      processingLockToken: token, telegramUpdateId: updateId,
    });
    jobId = created.id;
    await db.prepare(
      "UPDATE history_analysis_jobs SET processing_deadline_at = NOW() + INTERVAL '150 milliseconds' WHERE id = ?"
    ).bind(jobId).run();

    let startCalls = 0;
    const startedAt = Date.now();
    await assert.rejects(startHistoryAnalysisWorkflow(db, jobId, {
      token, generation: 1,
    }, {
      maxAttempts: 3,
      startWorkflow: () => {
        startCalls++;
        return new Promise(() => {});
      },
    }), /timed out|absolute deadline/i);
    const elapsed = Date.now() - startedAt;
    assert.equal(startCalls, 1);
    assert.ok(elapsed < 1_000, `start retries exceeded the absolute deadline: ${elapsed}ms`);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_tasks WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = 'workflow-start-deadline-owner'").run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = 50001").run();
    await db.close();
  }
});

test("an uncertain Workflow start can be retried with the same still-active execution identity", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000791;
  const updateId = 900000000000791;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Workflow retry identity test')"
    ).bind(chatId).run();
    const token = await acquireProcessingLock(db, "workflow-start-retry-owner");
    assert.equal(token, "workflow-start-retry-owner");
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    const task = await claimTelegramUpdateTask(db, {
      updateId,
      chatId,
      commandName: "ask",
      processingDeadlineMs: 5 * 60 * 1000,
      processingLockToken: token,
      token: "workflow-start-retry-task",
    });
    assert.equal(task.claimed, true);
    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 791,
      question: "Analyze the full history",
      processingLockToken: token,
      telegramUpdateId: updateId,
    });
    jobId = created.id;

    const active = await getActiveHistoryJobProcessingIdentity(db, jobId);
    assert.equal(active.token, token);
    assert.equal(Number(active.generation), 1);

    await db.prepare(
      "UPDATE mib_processing_lock SET token = 'another-owner' WHERE id = 1 AND token = ?"
    ).bind(token).run();
    assert.equal(await getActiveHistoryJobProcessingIdentity(db, jobId), null);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_tasks WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token IN ('workflow-start-retry-owner', 'another-owner')").run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

test("an abandoned webhook can recognize that its full-history request already has a durable Workflow job", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000491;
  const requestMessageId = 491;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Workflow handoff lookup test')"
    ).bind(chatId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId,
      question: "Analyze the full history",
    });
    jobId = created.id;

    const found = await findHistoryAnalysisJobForRequest(db, chatId, requestMessageId);
    assert.equal(found.id, jobId);
    assert.equal(found.status, "queued");
    assert.equal(await findHistoryAnalysisJobForRequest(db, chatId, requestMessageId + 1), null);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});





test("full-history jobs inherit the originating Telegram task's five-minute absolute deadline", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000429;
  const updateId = 900000000000429;
  const requestMessageId = 429;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'History deadline linkage test')"
    ).bind(chatId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    const task = await claimTelegramUpdateTask(db, {
      updateId,
      chatId,
      commandName: null,
      processingDeadlineMs: 5 * 60 * 1000,
      token: "history-five-minute-owner",
    });
    assert.equal(task.claimed, true);
    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId,
      question: "Analyze the full history",
      telegramUpdateId: updateId,
    });
    jobId = created.id;
    const linked = await db.prepare(
      "SELECT telegram_update_id, processing_deadline_at FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(Number(linked.telegram_update_id), updateId);
    assert.equal(
      new Date(linked.processing_deadline_at).getTime(),
      new Date(task.task.processing_deadline_at).getTime(),
    );
    const remaining = new Date(linked.processing_deadline_at).getTime() - Date.now();
    assert.ok(remaining > 4 * 60 * 1000 && remaining <= 5 * 60 * 1000);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});










test("a finalized history report is not redelivered after its absolute delivery deadline", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000432;
  const ownerToken = "expired-history-delivery-owner";
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Expired report delivery test')"
    ).bind(chatId).run();
    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 432, question: "Deliver this report",
      processingLockToken: ownerToken,
    });
    jobId = created.id;
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(ownerToken, Date.now() + 60_000).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'completed', result_text = 'Prepared report', " +
      "completed_at = NOW() - INTERVAL '1 minute', delivery_deadline_at = NOW() - INTERVAL '1 second' " +
      "WHERE id = ?"
    ).bind(jobId).run();

    await recoverPendingHistoryAnalysisWorkflowStarts(db);
    const job = await db.prepare(
      "SELECT status, error_code, processing_lock_token FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(job.status, "failed");
    assert.equal(job.error_code, "delivery_deadline_exceeded");
    assert.equal(job.processing_lock_token, null);
    assert.equal(await db.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ?"
    ).bind(ownerToken).first(), null);
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(ownerToken).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

test("full-history timeout is handed to its Workflow notice without a duplicate generic task reply", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000431;
  const updateId = 900000000000431;
  const ownerToken = "history-timeout-task-owner";
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'History timeout routing test')"
    ).bind(chatId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId, processingDeadlineMs: 5 * 60 * 1000,
      processingLockToken: ownerToken, token: "history-timeout-task-lease",
    })).claimed, true);
    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 431, question: "Analyze full history",
      processingLockToken: ownerToken, telegramUpdateId: updateId,
    });
    jobId = created.id;
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(ownerToken, Date.now() + 60_000).run();
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET processing_deadline_at = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(updateId).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'running', workflow_run_id = 'history-timeout-run', " +
      "processing_deadline_at = NOW() - INTERVAL '1 second' WHERE id = ?"
    ).bind(jobId).run();

    assert.equal(await failExpiredTelegramUpdateTasks(db), 1);
    const task = await db.prepare(
      "SELECT status, response_parts, last_error, processing_lock_token FROM mib_telegram_update_tasks WHERE update_id = ?"
    ).bind(updateId).first();
    assert.equal(task.status, "failed");
    assert.equal(task.response_parts, null);
    assert.equal(task.last_error, "History analysis Workflow owns this request");
    assert.equal(task.processing_lock_token, null);
    assert.equal(await db.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ?"
    ).bind(ownerToken).first(), null);

    await recoverPendingHistoryAnalysisWorkflowStarts(db);
    const job = await db.prepare(
      "SELECT status, error_code FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(job.status, "failed");
    assert.equal(job.error_code, "processing_deadline_exceeded");
    assert.ok(await db.prepare(
      "SELECT job_id FROM history_analysis_job_notifications WHERE job_id = ? AND status = 'pending'"
    ).bind(jobId).first());
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(ownerToken).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

test("history workflow recovery terminalizes expired analysis and releases its global slot", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000430;
  const ownerToken = "expired-history-deadline-owner";
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Expired history recovery test')"
    ).bind(chatId).run();
    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 430,
      question: "Expire this analysis",
      processingLockToken: ownerToken,
    });
    jobId = created.id;
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(ownerToken, Date.now() + 60_000).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'running', workflow_run_id = 'expired-run', " +
      "processing_deadline_at = NOW() - INTERVAL '1 second' WHERE id = ?"
    ).bind(jobId).run();

    const recovered = await recoverPendingHistoryAnalysisWorkflowStarts(db);
    assert.deepEqual(recovered, { checked: 0, recovered: 0, failed: 0, skippedBusy: 0 });
    const job = await db.prepare(
      "SELECT status, error_code, processing_lock_token FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(job.status, "failed");
    assert.equal(job.error_code, "processing_deadline_exceeded");
    assert.equal(job.processing_lock_token, null);
    assert.equal(await db.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ?"
    ).bind(ownerToken).first(), null);
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(ownerToken).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

test("workflow start recovery retries back off without extending the job expiry window", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000465;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Workflow retry test')"
    ).bind(chatId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 1001,
      question: "Retry workflow start",
      processingLockToken: "workflow-retry-owner",
    });
    jobId = created.id;
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind("workflow-retry-owner", Date.now() + 30 * 60 * 1000).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET updated_at = NOW() - INTERVAL '2 hours' WHERE id = ?"
    ).bind(jobId).run();
    const before = await db.prepare(
      "SELECT updated_at FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();

    const first = await scheduleHistoryAnalysisWorkflowStartRetry(db, jobId, "workflow-retry-owner", 1);
    assert.equal(Number(first.workflow_start_attempts), 1);
    const firstDelay = new Date(first.workflow_start_next_attempt_at).getTime() - Date.now();
    assert.ok(firstDelay >= 4_000 && firstDelay <= 6_000);

    await db.prepare(
      "UPDATE history_analysis_jobs SET workflow_start_next_attempt_at = NOW() - INTERVAL '1 minute' WHERE id = ?"
    ).bind(jobId).run();
    const second = await scheduleHistoryAnalysisWorkflowStartRetry(db, jobId, "workflow-retry-owner", 1);
    assert.equal(Number(second.workflow_start_attempts), 2);
    const secondDelay = new Date(second.workflow_start_next_attempt_at).getTime() - Date.now();
    assert.ok(secondDelay >= 9_000 && secondDelay <= 11_000);

    const after = await db.prepare(
      "SELECT updated_at FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(new Date(after.updated_at).getTime(), new Date(before.updated_at).getTime());
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = 'workflow-retry-owner'").run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});



test("Workflow start recovery retries completed reports against their delivery deadline", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000417;
  const ownerToken = "workflow-delivery-retry-owner";
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Workflow delivery retry deadline test')"
    ).bind(chatId).run();
    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 417, question: "Recover the completed report",
      processingLockToken: ownerToken,
    });
    jobId = created.id;
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(ownerToken, Date.now() + 60_000).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'completed', result_text = 'Prepared report', " +
      "processing_deadline_at = NOW() - INTERVAL '1 second', delivery_deadline_at = NOW() + INTERVAL '25 seconds', " +
      "workflow_run_id = NULL WHERE id = ?"
    ).bind(jobId).run();

    const retry = await scheduleHistoryAnalysisWorkflowStartRetry(db, jobId, ownerToken, 1);
    assert.equal(Number(retry.workflow_start_attempts), 1);
    const nextAttempt = new Date(retry.workflow_start_next_attempt_at).getTime();
    assert.ok(nextAttempt > Date.now());
    assert.ok(nextAttempt <= Date.now() + 25_000);
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(ownerToken).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

test("scheduled history cleanup releases each chat lock before moving to the next chat", async () => {
  const transactions = [];
  const db = {
    prepare(sql) {
      let params = [];
      return {
        bind(...values) { params = values; return this; },
        async all() {
          if (sql.includes("SELECT DISTINCT job.chat_id")) {
            return { results: [{ chat_id: "chat-a" }, { chat_id: "chat-b" }] };
          }
          throw new Error("Unexpected top-level query: " + sql);
        },
        async first() {
          if (sql.includes("SELECT EXISTS")) return { pending: false };
          throw new Error("Unexpected top-level query: " + sql);
        },
      };
    },
    async transaction(callback) {
      const events = [];
      const tx = {
        prepare(sql) {
          let params = [];
          return {
            bind(...values) { params = values; return this; },
            async run() {
              events.push({ kind: "run", sql, params });
              return { meta: { changes: 0 } };
            },
            async all() {
              events.push({ kind: "all", sql, params });
              if (sql.includes("SELECT job.id")) return { results: [] };
              throw new Error("Unexpected transactional query: " + sql);
            },
          };
        },
      };
      const result = await callback(tx);
      transactions.push(events);
      return result;
    },
  };

  const result = await pruneExpiredHistoryAnalysisJobs(db, { chatLimit: 2 });
  assert.deepEqual(result, { chatsProcessed: 2, jobsPruned: 0, morePending: false });
  assert.equal(transactions.length, 2);
  for (const [index, events] of transactions.entries()) {
    assert.equal(events.length, 5);
    assert.ok(events[0].sql.includes("hashtextextended(?::text, 0)"));
    assert.equal(events[0].params[0], index === 0 ? "chat-a" : "chat-b");
    assert.match(events[1].sql, /mib-global-processing-slot/);
    assert.match(events[2].sql, /topic_catalog_expires_at <= NOW\(\)/);
    assert.match(events[3].sql, /DELETE FROM history_analysis_topic_selections/);
    assert.ok(events[4].sql.includes("SELECT job.id"));
  }
});

test("stale-job cleanup preserves an old history job while its Workflow lock lease is active", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000477;
  const lockToken = "active-stale-workflow-lock";
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE token = ?").bind(lockToken).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Active stale workflow test')"
    ).bind(chatId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 477,
      question: "Long-running analysis",
      processingLockToken: lockToken,
    });
    jobId = created.id;
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(lockToken, Date.now() + 60_000).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET updated_at = NOW() - INTERVAL '2 days' WHERE id = ?"
    ).bind(jobId).run();

    const cleanup = await pruneExpiredHistoryAnalysisJobs(db);
    assert.equal(cleanup.jobsPruned, 0);

    const job = await db.prepare(
      "SELECT status, processing_lock_token FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(job.status, "queued");
    assert.equal(job.processing_lock_token, lockToken);

    const lock = await db.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1"
    ).first();
    assert.equal(lock.token, lockToken);
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE token = ?").bind(lockToken).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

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
      `VALUES (?, 0, 0, '["201"]'::jsonb, '[{"messageId":"201","partIndex":1}]'::jsonb, 'Temporary summary')`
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


test("source expiry invalidates a completed report before it can be delivered", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000457;
  const userId = 9000000000457;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Completed history job test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_job_completed', 'Completed')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 201, ?, 'user', NOW() - INTERVAL '1 minute', 'Source message', 'text'), " +
      "(?, 202, ?, 'user', NOW(), 'Analysis request', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    const job = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 202,
      requesterUserId: userId,
      question: "Проанализируй историю",
    });
    jobId = job.id;
    await db.prepare(
      "INSERT INTO history_analysis_job_summaries " +
      "(job_id, level, item_index, message_ids, source_parts, summary) " +
      `VALUES (?, 0, 0, '["201"]'::jsonb, '[{"messageId":"201","partIndex":1}]'::jsonb, 'Temporary summary')`
    ).bind(jobId).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'completed', result_text = 'Final report' WHERE id = ?"
    ).bind(jobId).run();

    await db.prepare("DELETE FROM messages WHERE chat_id = ? AND message_id = 201").bind(chatId).run();

    const result = await db.prepare(
      "SELECT status, error_code, question, result_text, requester_user_id, workflow_run_id, " +
      "is_creator, message_count, chunk_count, reduction_levels, delivery_part_count " +
      "FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(result.status, "failed");
    assert.equal(result.error_code, "source_history_changed");
    assert.equal(result.question, "");
    assert.equal(result.result_text, null);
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

test("new history jobs expire abandoned jobs and remove their temporary artifacts", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000458;
  const userId = 9000000000458;
  let staleJobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Stale history job test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_job_stale', 'Stale')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 301, ?, 'user', NOW() - INTERVAL '2 minutes', 'Old source', 'text'), " +
      "(?, 302, ?, 'user', NOW() - INTERVAL '1 minute', 'Another source', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    const stale = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 302,
      requesterUserId: userId,
      question: "Старый анализ",
      isCreator: true,
    });
    staleJobId = stale.id;
    await db.prepare(
      "INSERT INTO history_analysis_job_summaries " +
      "(job_id, level, item_index, message_ids, source_parts, summary) " +
      `VALUES (?, 0, 0, '["301"]'::jsonb, '[{"messageId":"301","partIndex":1}]'::jsonb, 'Old summary')`
    ).bind(staleJobId).run();
    await db.prepare(
      "INSERT INTO history_analysis_job_deliveries (job_id, part_index, part_count, telegram_message_id) VALUES (?, 0, 1, 987654)"
    ).bind(staleJobId).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'running', workflow_run_id = 'stale-run-id', " +
      "chunk_count = 4, reduction_levels = 2, delivery_part_count = 3, " +
      "updated_at = NOW() - INTERVAL '2 days' WHERE id = ?"
    ).bind(staleJobId).run();

    const fresh = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 303,
      requesterUserId: userId,
      question: "Новый анализ",
    });
    assert.equal(fresh.duplicate, false);

    const expired = await db.prepare(
      "SELECT status, error_code, question, result_text, requester_user_id, workflow_run_id, " +
      "is_creator, message_count, chunk_count, reduction_levels, delivery_part_count " +
      "FROM history_analysis_jobs WHERE id = ?"
    ).bind(staleJobId).first();
    assert.equal(expired.status, "failed");
    assert.equal(expired.error_code, "stale_job_expired");
    assert.equal(expired.question, "");
    assert.equal(expired.result_text, null);
    assert.equal(expired.requester_user_id, null);
    assert.equal(expired.workflow_run_id, null);
    assert.equal(expired.is_creator, false);
    assert.equal(Number(expired.message_count), 0);
    assert.equal(Number(expired.chunk_count), 0);
    assert.equal(Number(expired.reduction_levels), 0);
    assert.equal(expired.delivery_part_count, null);

    const artifacts = await db.prepare(
      "SELECT " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_summaries WHERE job_id = ?) AS summaries, " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_messages WHERE job_id = ?) AS sources"
    ).bind(staleJobId, staleJobId).first();
    assert.equal(Number(artifacts.summaries), 0);
    assert.equal(Number(artifacts.sources), 0);
    const deliveries = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM history_analysis_job_deliveries WHERE job_id = ?"
    ).bind(staleJobId).first();
    assert.equal(Number(deliveries.count), 0);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});


test("source expiry invalidates a claimed report while it is awaiting delivery", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000459;
  const userId = 9000000000459;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Sending history job test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_job_sending', 'Sending')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 401, ?, 'user', NOW() - INTERVAL '1 minute', 'Source message', 'text'), " +
      "(?, 402, ?, 'user', NOW(), 'Analysis request', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 402,
      requesterUserId: userId,
      question: "Проанализируй историю",
    });
    jobId = created.id;
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'sending', result_text = 'Final report', " +
      "send_claimed_at = NOW() WHERE id = ?"
    ).bind(jobId).run();

    await db.prepare("DELETE FROM messages WHERE chat_id = ? AND message_id = 401")
      .bind(chatId).run();

    const result = await db.prepare(
      "SELECT status, error_code, result_text, send_claimed_at FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(result.status, "failed");
    assert.equal(result.error_code, "source_history_changed");
    assert.equal(result.result_text, null);
    assert.equal(result.send_claimed_at, null);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});


test("delivery retention exemption applies only to the report being delivered", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000460;
  const userId = 9000000000460;
  let deliveredJobId;
  let activeJobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Scoped retention exemption test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_job_scope', 'Scope')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 501, ?, 'user', NOW() - INTERVAL '2 minutes', 'Shared source', 'text'), " +
      "(?, 502, ?, 'user', NOW() - INTERVAL '1 minute', 'First request', 'text'), " +
      "(?, 503, ?, 'user', NOW(), 'Second request', 'text')"
    ).bind(chatId, userId, chatId, userId, chatId, userId).run();

    const delivered = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 502, requesterUserId: userId, question: "First report",
    });
    deliveredJobId = delivered.id;
    const active = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 503, requesterUserId: userId, question: "Second report",
    });
    activeJobId = active.id;

    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'sending' WHERE id = ?"
    ).bind(deliveredJobId).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'running' WHERE id = ?"
    ).bind(activeJobId).run();

    await db.transaction(async tx => {
      await tx.prepare(
        "SELECT set_config('mib.skip_history_job_invalidation', ?, true)"
      ).bind(deliveredJobId).run();
      await tx.prepare(
        "DELETE FROM messages WHERE chat_id = ? AND message_id = 501"
      ).bind(chatId).run();
    });

    const states = await db.prepare(
      "SELECT id, status, error_code FROM history_analysis_jobs WHERE id IN (?, ?)"
    ).bind(deliveredJobId, activeJobId).all();
    const byId = new Map(states.results.map(row => [row.id, row]));
    assert.equal(byId.get(deliveredJobId).status, "sending");
    assert.equal(byId.get(activeJobId).status, "failed");
    assert.equal(byId.get(activeJobId).error_code, "source_history_changed");
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});



test("scheduled cleanup prunes expired history artifacts without a new chat request", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000461;
  const userId = 9000000000461;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Scheduled cleanup test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_job_cron', 'Cron')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 601, ?, 'user', NOW() - INTERVAL '2 minutes', 'Source message', 'text'), " +
      "(?, 602, ?, 'user', NOW() - INTERVAL '1 minute', 'Analysis request', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 602,
      requesterUserId: userId,
      question: "Abandoned analysis",
    });
    jobId = created.id;
    await db.prepare(
      "INSERT INTO history_analysis_job_summaries " +
      "(job_id, level, item_index, message_ids, source_parts, summary) " +
      `VALUES (?, 0, 0, '["601"]'::jsonb, '[{"messageId":"601","partIndex":1}]'::jsonb, 'Temporary summary')`
    ).bind(jobId).run();
    await db.prepare(
      "INSERT INTO history_analysis_job_deliveries (job_id, part_index, part_count, telegram_message_id) VALUES (?, 0, 1, 987655)"
    ).bind(jobId).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'running', updated_at = NOW() - INTERVAL '2 days' WHERE id = ?"
    ).bind(jobId).run();

    const cleanup = await pruneExpiredHistoryAnalysisJobs(db);
    assert.equal(cleanup.chatsProcessed, 1);
    assert.equal(cleanup.jobsPruned, 1);
    assert.equal(cleanup.morePending, false);

    const expired = await db.prepare(
      "SELECT status, error_code, question, result_text FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(expired.status, "failed");
    assert.equal(expired.error_code, "stale_job_expired");
    assert.equal(expired.question, "");
    assert.equal(expired.result_text, null);

    const artifacts = await db.prepare(
      "SELECT " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_summaries WHERE job_id = ?) AS summaries, " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_messages WHERE job_id = ?) AS sources, " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_deliveries WHERE job_id = ?) AS deliveries"
    ).bind(jobId, jobId, jobId).first();
    assert.equal(Number(artifacts.summaries), 0);
    assert.equal(Number(artifacts.sources), 0);
    assert.equal(Number(artifacts.deliveries), 0);
    const notification = await db.prepare(
      "SELECT status FROM history_analysis_job_notifications WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(notification.status, "pending");
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});


test("source-history-change notices remain durable until Telegram accepts them", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000462;
  const userId = 9000000000462;
  let jobId;
  let waitingJobId;
  const originalFetch = globalThis.fetch;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'private', 'Failure notification test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_failure_notice', 'Notice')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 701, ?, 'user', NOW() - INTERVAL '1 minute', 'Source message', 'text'), " +
      "(?, 702, ?, 'user', NOW(), 'Analysis request', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    await db.prepare("DELETE FROM command_reply_templates WHERE command_key = 'history_failure_source_changed'").run();
    const customNotice = "У".repeat(3500);
    await db.prepare(
      "INSERT INTO command_reply_templates (command_key, template, updated_by) VALUES ('history_failure_source_changed', ?, 1)"
    ).bind(customNotice).run();
    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 702, requesterUserId: userId, question: "Analyze history",
    });
    jobId = created.id;
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'source_history_changed', " +
      "question = '', updated_at = NOW() WHERE id = ?"
    ).bind(jobId).run();

    const queued = await db.prepare(
      "SELECT status, attempts FROM history_analysis_job_notifications WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(queued.status, "pending");
    assert.equal(Number(queued.attempts), 0);

    let fetchCount = 0;
    const outboundMessages = [];
    globalThis.fetch = async (_url, init = {}) => {
      let payload = {};
      try {
        payload = JSON.parse(init.body || "{}");
        outboundMessages.push(payload.text || "");
      } catch {}
      const thisCall = ++fetchCount;
      if (thisCall === 1) {
        // Simulate a notification send that outlives its ten-minute lease.
        // A recovery worker reclaims and completes the row before the old
        // Telegram request returns.
        await db.prepare(
          "UPDATE history_analysis_job_notifications SET claimed_at = NOW() - INTERVAL '11 minutes' WHERE job_id = ?"
        ).bind(jobId).run();
        const recovered = await processPendingHistoryJobFailureNotifications(
          db,
          { TELEGRAM_BOT_TOKEN: "test-token" },
          { jobId, limit: 1 },
        );
        assert.deepEqual(recovered, { claimed: 1, sent: 1, failed: 0 });
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            message_id: thisCall === 1 ? 9701 : thisCall === 2 ? 9702 : 9703,
            date: Math.floor(Date.now() / 1000),
            text: payload.text || "",
            chat: { id: chatId, type: "private" },
          },
        }),
      };
    };

    const outcome = await processPendingHistoryJobFailureNotifications(
      db,
      { TELEGRAM_BOT_TOKEN: "test-token" },
      { jobId, limit: 1 },
    );
    assert.deepEqual(outcome, { claimed: 1, sent: 0, failed: 1 });
    assert.equal(outboundMessages.length, 2);
    assert.ok(outboundMessages.every(message => message === customNotice));

    const delivered = await db.prepare(
      "SELECT status, attempts, sent_at, telegram_message_id FROM history_analysis_job_notifications WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(delivered.status, "sent");
    assert.equal(Number(delivered.attempts), 2);
    assert.equal(Number(delivered.telegram_message_id), 9702);
    assert.ok(delivered.sent_at);
    const storedNotice = await db.prepare(
      "SELECT message_id, sender_type, text FROM messages " +
      "WHERE chat_id = ? AND message_id = 9702"
    ).bind(chatId).all();
    assert.equal(storedNotice.results.length, 1);
    assert.equal(Number(storedNotice.results[0].message_id), 9702);
    assert.equal(storedNotice.results[0].sender_type, "bot");
    assert.equal(storedNotice.results[0].text, customNotice);
    const staleNotice = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ? AND message_id = 9701"
    ).bind(chatId).first();
    assert.equal(Number(staleNotice.count), 0);

    const job = await db.prepare(
      "SELECT error_code FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(job.error_code, "source_history_changed_notified");

    const sourceCount = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(Number(sourceCount.count), 0);
  } finally {
    globalThis.fetch = originalFetch;
    await db.prepare("DELETE FROM command_reply_templates WHERE command_key = 'history_failure_source_changed'").run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});

test("source-history-change notices remain queued with backoff for the next maintenance run", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000463;
  const userId = 9000000000463;
  let jobId;
  let waitingJobId;
  const originalFetch = globalThis.fetch;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'private', 'Failure retry test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_failure_retry', 'Retry')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 801, ?, 'user', NOW() - INTERVAL '1 minute', 'Source message', 'text'), " +
      "(?, 802, ?, 'user', NOW(), 'Analysis request', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 802, requesterUserId: userId, question: "Analyze history",
    });
    jobId = created.id;
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'source_history_changed', " +
      "question = '', updated_at = NOW() WHERE id = ?"
    ).bind(jobId).run();

    globalThis.fetch = async () => { throw new Error("Telegram temporarily unavailable"); };
    const outcome = await processPendingHistoryJobFailureNotifications(
      db,
      { TELEGRAM_BOT_TOKEN: "test-token" },
      { jobId, limit: 1 },
    );
    assert.deepEqual(outcome, { claimed: 1, sent: 0, failed: 1 });

    const queued = await db.prepare(
      "SELECT status, attempts, next_attempt_at, last_error, telegram_message_id FROM history_analysis_job_notifications WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(queued.status, "pending");
    assert.equal(queued.telegram_message_id, null);
    assert.equal(Number(queued.attempts), 1);
    const unsentNotice = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ? AND reply_to_message_id = 802 AND sender_type = 'bot'"
    ).bind(chatId).first();
    assert.equal(Number(unsentNotice.count), 0);
    assert.ok(new Date(queued.next_attempt_at).getTime() > Date.now());
    assert.match(queued.last_error, /temporarily unavailable/);

    const waitingJob = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 803, requesterUserId: userId, question: "A later request",
    });
    waitingJobId = waitingJob.id;
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    const requestLock = await acquireProcessingLock(db);
    assert.ok(requestLock, "an undelivered failure notice must not block a new request");
    await releaseProcessingLock(db, requestLock);
    const recoveredWaitingJob = await claimHistoryJobProcessingLock(db, waitingJobId);
    assert.equal(recoveredWaitingJob.generation, 2,
      "scheduled Workflow recovery must not wait for an unrelated failure notice");
    assert.ok(recoveredWaitingJob.token);
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();

    // A Telegram 429 may specify a wait longer than the notification queue's
    // exponential backoff. Never schedule an attempt before that deadline.
    await db.prepare(
      "UPDATE history_analysis_job_notifications SET next_attempt_at = NOW() WHERE job_id = ?"
    ).bind(jobId).run();
    globalThis.fetch = async () => ({
      ok: false,
      status: 429,
      text: async () => JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: 3600 },
      }),
    });
    const rateLimited = await processPendingHistoryJobFailureNotifications(
      db,
      { TELEGRAM_BOT_TOKEN: "test-token" },
      { jobId, limit: 1 },
    );
    assert.deepEqual(rateLimited, { claimed: 1, sent: 0, failed: 1 });
    const rateLimitedNotice = await db.prepare(
      "SELECT status, attempts, next_attempt_at, last_error FROM history_analysis_job_notifications WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(rateLimitedNotice.status, "pending");
    assert.equal(Number(rateLimitedNotice.attempts), 2);
    assert.ok(new Date(rateLimitedNotice.next_attempt_at).getTime() > Date.now() + 3590_000);
    assert.match(rateLimitedNotice.last_error, /Too Many Requests/);

    await db.prepare(
      "UPDATE history_analysis_job_notifications SET telegram_message_id = 9702 WHERE job_id = ?"
    ).bind(jobId).run();
    await db.prepare(
      "UPDATE history_analysis_job_notifications SET next_attempt_at = NOW() WHERE job_id = ?"
    ).bind(jobId).run();

    let telegramCalled = false;
    globalThis.fetch = async () => {
      telegramCalled = true;
      throw new Error("A persisted notice must not be sent twice");
    };
    const recovered = await processPendingHistoryJobFailureNotifications(
      db,
      { TELEGRAM_BOT_TOKEN: "test-token" },
      { jobId, limit: 1 },
    );
    assert.deepEqual(recovered, { claimed: 1, sent: 1, failed: 0 });
    assert.equal(telegramCalled, false);

    const completed = await db.prepare(
      "SELECT status, attempts FROM history_analysis_job_notifications WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(completed.status, "sent");
    assert.equal(Number(completed.attempts), 3);

  } finally {
    globalThis.fetch = originalFetch;
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});


test("scheduled cleanup prunes expired artifacts but preserves a pending failure notice", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000464;
  const userId = 9000000000464;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Pending notice retention test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_pending_notice', 'Pending')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 901, ?, 'user', NOW() - INTERVAL '1 minute', 'Source message', 'text'), " +
      "(?, 902, ?, 'user', NOW(), 'Analysis request', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 902, requesterUserId: userId, question: "Abandoned analysis",
    });
    jobId = created.id;
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'workflow_failed', " +
      "updated_at = NOW() - INTERVAL '2 days' WHERE id = ?"
    ).bind(jobId).run();

    const cleanup = await pruneExpiredHistoryAnalysisJobs(db);
    assert.equal(cleanup.jobsPruned, 1);

    const preserved = await db.prepare(
      "SELECT j.status, n.status AS notification_status, " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_messages WHERE job_id = j.id) AS source_count " +
      "FROM history_analysis_jobs j JOIN history_analysis_job_notifications n ON n.job_id = j.id " +
      "WHERE j.id = ?"
    ).bind(jobId).first();
    assert.equal(preserved.status, "failed");
    assert.equal(preserved.notification_status, "pending");
    assert.equal(Number(preserved.source_count), 0);

    const firstPrune = await db.prepare(
      "SELECT updated_at FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    const repeatedCleanup = await pruneExpiredHistoryAnalysisJobs(db);
    assert.deepEqual(repeatedCleanup, { chatsProcessed: 0, jobsPruned: 0, morePending: false });
    const afterRepeatedCleanup = await db.prepare(
      "SELECT updated_at FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(afterRepeatedCleanup.updated_at.getTime(), firstPrune.updated_at.getTime());

    await db.prepare(
      "UPDATE history_analysis_job_notifications SET status = 'sent', sent_at = NOW() - INTERVAL '2 days' WHERE job_id = ?"
    ).bind(jobId).run();
    await db.prepare(
      "UPDATE history_analysis_jobs SET updated_at = NOW() - INTERVAL '2 days' WHERE id = ?"
    ).bind(jobId).run();
    const sentNoticeCleanup = await pruneExpiredHistoryAnalysisJobs(db);
    assert.equal(sentNoticeCleanup.jobsPruned, 1);
    const removedNotice = await db.prepare(
      "SELECT job_id FROM history_analysis_job_notifications WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(removedNotice, null);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});

test("history analysis jobs retain the global processing lock until durable delivery", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000099;
  const userId = 9000000000099;
  const token = "history-processing-lock-test";
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Processing lock handoff test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'lock_handoff', 'Lock')"
    ).bind(userId).run();
    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 9901,
      requesterUserId: userId,
      question: "Lock handoff",
      processingLockToken: token,
    });
    const stored = await db.prepare(
      "SELECT processing_lock_token, execution_generation FROM history_analysis_jobs WHERE id = ?"
    ).bind(created.id).first();
    assert.equal(stored.processing_lock_token, token);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});

test("a delayed history report retry extends only its active PostgreSQL processing lease", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000501;
  const token = "history-retry-lease-extension";
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Retry lease extension test')"
    ).bind(chatId).run();
    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 1501, question: "A delayed report", processingLockToken: token,
    });
    jobId = created.id;
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'sending', " +
      "delivery_deadline_at = NOW() + INTERVAL '2 hours' WHERE id = ?"
    ).bind(jobId).run();
    const now = Date.now();
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(token, now + 30 * 60 * 1000).run();

    assert.equal(await extendHistoryJobProcessingLockForRetry(
      db, jobId, token, 1, 60 * 60 * 1000, now,
    ), token);
    const extended = await db.prepare(
      "SELECT lease_until FROM mib_processing_lock WHERE id = 1 AND token = ?"
    ).bind(token).first();
    assert.ok(Number(extended.lease_until) > now + 90 * 60 * 1000 - 1000);

    await db.prepare(
      "UPDATE mib_processing_lock SET lease_until = ? WHERE id = 1 AND token = ?"
    ).bind(Date.now() - 1, token).run();
    const expired = await db.prepare(
      "SELECT lease_until FROM mib_processing_lock WHERE id = 1 AND token = ?"
    ).bind(token).first();
    await assert.rejects(
      extendHistoryJobProcessingLockForRetry(db, jobId, token, 1, 60_000, Date.now()),
      /no longer owns the global MIB processing lock/,
    );
    const unchanged = await db.prepare(
      "SELECT lease_until FROM mib_processing_lock WHERE id = 1 AND token = ?"
    ).bind(token).first();
    assert.equal(Number(unchanged.lease_until), Number(expired.lease_until));
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE token = ?").bind(token).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

test("scheduled Workflow recovery claims an expired job lock only when MIB is free", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000499;
  const staleToken = "recover-history-lock-token";
  const busyToken = "other-active-request-token";
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Workflow lock recovery test')"
    ).bind(chatId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 1499,
      question: "Recover lock",
      processingLockToken: staleToken,
    });
    jobId = created.id;

    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(busyToken, Date.now() + 60 * 60 * 1000).run();

    const blocked = await claimHistoryJobProcessingLock(db, jobId);
    assert.equal(blocked, null);
    const stillBusy = await db.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1"
    ).first();
    assert.equal(stillBusy.token, busyToken);

    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    const reclaimed = await claimHistoryJobProcessingLock(db, jobId);
    assert.equal(reclaimed.generation, 2);
    assert.ok(reclaimed.token);
    assert.notEqual(reclaimed.token, staleToken);
    const lock = await db.prepare(
      "SELECT token, lease_until FROM mib_processing_lock WHERE id = 1"
    ).first();
    assert.equal(lock.token, reclaimed.token);
    const storedJob = await db.prepare(
      "SELECT processing_lock_token, execution_generation FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(storedJob.processing_lock_token, reclaimed.token);
    assert.equal(Number(storedJob.execution_generation), 2);
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE token IN (?, ?)").bind(staleToken, busyToken).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

test("scheduled cleanup removes a delivered failure notice after its retention window", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000466;
  const userId = 9000000000466;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Sent notice cleanup test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_sent_notice', 'Sent')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 1001, ?, 'user', NOW() - INTERVAL '1 minute', 'Source message', 'text'), " +
      "(?, 1002, ?, 'user', NOW(), 'Analysis request', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 1002, requesterUserId: userId, question: "Old analysis",
    });
    jobId = created.id;
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'workflow_failed', " +
      "updated_at = NOW() - INTERVAL '2 days' WHERE id = ?"
    ).bind(jobId).run();
    await db.prepare(
      "UPDATE history_analysis_job_notifications SET status = 'sent', telegram_message_id = 9703, " +
      "sent_at = NOW() - INTERVAL '2 days', updated_at = NOW() - INTERVAL '2 days' WHERE job_id = ?"
    ).bind(jobId).run();

    const cleanup = await pruneExpiredHistoryAnalysisJobs(db);
    assert.equal(cleanup.jobsPruned, 1);

    const retainedJob = await db.prepare(
      "SELECT status FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(retainedJob.status, "failed");
    const notification = await db.prepare(
      "SELECT job_id FROM history_analysis_job_notifications WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(notification, null);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});


test("count-limited history jobs snapshot exactly the requested latest messages in chronological order", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000788;
  const userId = 9000000000788;
  const requestMessageId = 2506;
  let jobId;
  let largerJobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Count-limited history snapshot test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'history_count_test', 'Count')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "SELECT ?, message_id, ?, 'user', NOW() - ((2505 - message_id) * INTERVAL '1 minute'), " +
      "'Message ' || message_id::text, 'text' FROM generate_series(1, 2505) AS seq(message_id)"
    ).bind(chatId, userId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId, requesterUserId: userId,
      question: "Что обсуждали за последние 2000 сообщений?",
      messageLimit: 2000,
    });
    jobId = created.id;
    const snapshot = await db.prepare(
      "SELECT message_id, ordinal FROM history_analysis_job_messages WHERE job_id = ? ORDER BY ordinal ASC"
    ).bind(jobId).all();
    assert.equal(snapshot.results.length, 2000);
    assert.equal(Number(snapshot.results[0].message_id), 506);
    assert.equal(Number(snapshot.results.at(-1).message_id), 2505);
    assert.equal(Number(snapshot.results[0].ordinal), 1);
    assert.equal(Number(snapshot.results.at(-1).ordinal), 2000);
    assert.equal(Number(created.message_count), 2000);

    const larger = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 2507, requesterUserId: userId,
      question: "Что обсуждали за последние 3000 сообщений?",
      messageLimit: 3000,
    });
    largerJobId = larger.id;
    const available = await db.prepare(
      "SELECT COUNT(*)::integer AS count, MIN(message_id) AS first_id, MAX(message_id) AS last_id " +
      "FROM history_analysis_job_messages WHERE job_id = ?"
    ).bind(largerJobId).first();
    assert.equal(Number(available.count), 2505);
    assert.equal(Number(available.first_id), 1);
    assert.equal(Number(available.last_id), 2505);
    assert.equal(Number(larger.message_count), 2505);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});



test("technical history failure notifications are delivered to Creator DM, never to the originating group", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000574;
  const userId = 9000000000574;
  const creatorId = 9000000000575;
  let jobId;
  const originalFetch = globalThis.fetch;
  const telegramCalls = [];
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(chatId, creatorId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'group', 'Creator diagnostic routing test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'creator_diag_test', 'Diagnostic')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 901, ?, 'user', NOW() - INTERVAL '1 minute', 'Source message', 'text'), " +
      "(?, 902, ?, 'user', NOW(), 'Analysis request', 'text')"
    ).bind(chatId, userId, chatId, userId).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId: 902, requesterUserId: userId, question: "Analyze history",
    });
    jobId = created.id;
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'failed', error_code = 'workflow_failed', " +
      "question = '', updated_at = NOW() WHERE id = ?"
    ).bind(jobId).run();
    await db.prepare(
      "UPDATE history_analysis_job_notifications SET last_error = ? WHERE job_id = ?"
    ).bind(JSON.stringify({
      name: "GeminiInferenceError",
      provider: "gemini",
      status: 503,
      message: "Gemini temporarily unavailable",
    }), jobId).run();

    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      telegramCalls.push({ url: String(url), body });
      return new Response(JSON.stringify({
        ok: true,
        result: {
          message_id: 903,
          date: 1798040000,
          chat: { id: creatorId, type: "private" },
          text: body.text,
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const outcome = await processPendingHistoryJobFailureNotifications(
      db,
      { TELEGRAM_BOT_TOKEN: "test-token", CREATOR_TELEGRAM_ID: String(creatorId) },
      { jobId, limit: 1 },
    );

    assert.deepEqual(outcome, { claimed: 1, sent: 1, failed: 0 });
    assert.equal(telegramCalls.length, 1);
    assert.equal(String(telegramCalls[0].body.chat_id), String(creatorId));
    assert.match(telegramCalls[0].body.text, /GeminiInferenceError/);
    assert.match(telegramCalls[0].body.text, /HTTP:<\/b> 503/);

    const notification = await db.prepare(
      "SELECT status, telegram_message_id FROM history_analysis_job_notifications WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(notification.status, "sent");
    assert.equal(Number(notification.telegram_message_id), 903);

    const groupReplies = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages " +
      "WHERE chat_id = ? AND reply_to_message_id = 902 AND sender_type = 'bot'"
    ).bind(chatId).first();
    assert.equal(Number(groupReplies.count), 0);

    const creatorDiagnostic = await db.prepare(
      "SELECT text FROM messages WHERE chat_id = ? AND message_id = ? AND sender_type = 'bot'"
    ).bind(creatorId, 903).first();
    assert.match(creatorDiagnostic.text, /GeminiInferenceError/);
  } finally {
    globalThis.fetch = originalFetch;
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(chatId, creatorId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close();
  }
});

test("topic catalogs are selectable only after delivery, by their requester or a reply to the exact catalog message", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000888;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Topic catalog selection test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (50001, 'topic_catalog_test', 'Topic test')"
    ).run();

    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 888,
      requesterUserId: 50001,
      question: "What was discussed in the last 100 messages?",
      analysisMode: "topic_catalog",
    });
    jobId = created.id;
    assert.equal(created.analysis_mode, "topic_catalog");

    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'completed', topic_catalog = ?::jsonb, " +
      "topic_catalog_expires_at = NOW() + INTERVAL '2 hours' WHERE id = ?"
    ).bind(JSON.stringify({ version: 1, topics: [{ id: "1", title: "Plans", detail: "Detailed interpretation.", source_ids: [] }] }), jobId).run();

    // A catalog is not selectable by reply until Telegram delivery has a durable checkpoint.
    assert.equal(await findHistoryTopicSelectionSession(db, {
      chatId, requesterUserId: 50001,
    }), null);

    await db.prepare(
      "INSERT INTO history_analysis_job_deliveries (job_id, part_index, part_count, telegram_message_id) " +
      "VALUES (?, 0, 1, 78888)"
    ).bind(jobId).run();
    await db.prepare("UPDATE history_analysis_jobs SET status = 'sent' WHERE id = ?").bind(jobId).run();

    const requesterSession = await findHistoryTopicSelectionSession(db, {
      chatId, requesterUserId: 50001,
    });
    assert.equal(requesterSession.id, jobId);
    assert.equal(requesterSession.topic_catalog.topics[0].title, "Plans");

    const replySession = await findHistoryTopicSelectionSession(db, {
      chatId, requesterUserId: 99999, replyToMessageId: 78888,
    });
    assert.equal(replySession.id, jobId);

    assert.equal(await saveHistoryTopicSelection(db, {
      chatId, requesterUserId: 99999, jobId, topicNumber: 1,
    }), true);
    const activeSelection = await findActiveHistoryTopicSelectionSession(db, {
      chatId, requesterUserId: 99999,
    });
    assert.equal(activeSelection.id, jobId);
    assert.equal(Number(activeSelection.selected_topic_number), 1);
    assert.equal(await saveHistoryTopicSelection(db, {
      chatId, requesterUserId: 99999, jobId, topicNumber: 2,
    }), false);

    assert.equal(await findHistoryTopicSelectionSession(db, {
      chatId, requesterUserId: 99999,
    }), null);
    assert.equal(await findHistoryTopicSelectionSession(db, {
      chatId, requesterUserId: 99999, replyToMessageId: 78889,
    }), null);

    await db.prepare(
      "UPDATE history_analysis_jobs SET topic_catalog_expires_at = NOW() - INTERVAL '1 second' WHERE id = ?"
    ).bind(jobId).run();
    assert.equal(await findHistoryTopicSelectionSession(db, {
      chatId, requesterUserId: 50001,
    }), null);
    assert.equal(await findActiveHistoryTopicSelectionSession(db, {
      chatId, requesterUserId: 99999,
    }), null);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = 50001").run();
    await db.close();
  }
});
