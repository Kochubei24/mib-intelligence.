import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { claimTelegramUpdate, pruneIgnoredTelegramUpdates } from "../src/telegram-update-receipts.js";
import { createHistoryAnalysisJob } from "../src/history-analysis-jobs.js";
import {
  claimTelegramUpdateTask, prepareTelegramUpdateResponse, claimTelegramUpdateTaskDelivery,
  advanceTelegramUpdateDelivery, completeTelegramUpdateTask, getTelegramUpdateTask,
  listRecoverableTelegramUpdateTasks, pruneTelegramUpdateTasks,
  completeTelegramUpdateTaskWithoutResponse, completeTelegramUpdateTaskForHistoryJob, markTelegramUpdateTaskFailed,
  failExpiredTelegramUpdateTasks, deferTelegramUpdateTaskDelivery,
  hasActiveTelegramUpdateTaskLease, prepareTelegramUpdateDeadlineFailureResponse,
  retryBlockedTelegramUpdateTaskFromControl,
  cancelBlockedTelegramUpdateTaskFromControl, resolveTelegramProcessingDeadlineMs,
} from "../src/telegram-update-tasks.js";

test("history topic selections get 180 seconds while ordinary and full-history requests keep their budgets", () => {
  assert.equal(resolveTelegramProcessingDeadlineMs(), 30_000);
  assert.equal(resolveTelegramProcessingDeadlineMs({ isHistoryTopicSelection: true }), 180_000);
  assert.equal(resolveTelegramProcessingDeadlineMs({ commandName: "ask" }), 300_000);
  assert.equal(resolveTelegramProcessingDeadlineMs({ isHistoryAnalysis: true }), 300_000);
  assert.equal(resolveTelegramProcessingDeadlineMs({
    commandName: "ask",
    isHistoryAnalysis: true,
    isHistoryTopicSelection: true,
  }), 300_000);
});

test("webhook renews active Telegram execution leases until its invocation finishes", async () => {
  const [webhook, taskSource] = await Promise.all([
    readFile(new URL("../src/index.js", import.meta.url), "utf8"),
    readFile(new URL("../src/telegram-update-tasks.js", import.meta.url), "utf8"),
  ]);
  assert.match(webhook, /renewTelegramUpdateTaskLease/);
  assert.match(webhook, /isHistoryTopicSelection: true/);
  assert.match(webhook, /resolveTelegramProcessingDeadlineMs/);
  assert.match(webhook, /const startTelegramTaskHeartbeat = \(\) =>/);
  assert.match(webhook, /command\?\.name === "ask"/);
  assert.match(webhook, /processingDeadlineMs: activeResponseOptions\.processingDeadlineMs/);
  assert.match(webhook, /updateId: update\.update_id/);
  assert.match(webhook, /startTelegramTaskHeartbeat\(\);/);
  assert.match(webhook, /clearInterval\(telegramTaskHeartbeat\)/);
  assert.match(taskSource, /AND lease_token = \?/);
  assert.match(taskSource, /AND lease_until > NOW\(\)/);
});

test("Telegram update task resumes prepared response at the first uncheckpointed fragment", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000014;
  const pendingUpdateId = updateId + 2;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);

    const first = await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, replyToMessageId: 987, commandName: "ask",
      persistHistory: false, token: "execution-owner",
    });
    assert.equal(first.claimed, true);
    assert.equal(first.task.command_name, "ask");
    assert.equal(first.task.persist_history, false);

    const duplicate = await claimTelegramUpdateTask(db, { updateId, chatId: 12345, token: "duplicate-owner" });
    assert.equal(duplicate.inProgress, true);

    assert.equal(await prepareTelegramUpdateResponse(db, updateId, "execution-owner", ["<b>Part one</b>", "Part two"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, updateId, "execution-owner"));
    assert.equal(await hasActiveTelegramUpdateTaskLease(db, updateId, "execution-owner"), true);
    assert.equal(await advanceTelegramUpdateDelivery(db, updateId, "execution-owner", 0, 456), true);
    await db.prepare("UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?").bind(updateId).run();

    assert.equal(await hasActiveTelegramUpdateTaskLease(db, updateId, "execution-owner"), false);
    const resumed = await claimTelegramUpdateTask(db, { updateId, chatId: 12345, token: "recovery-owner" });
    assert.equal(resumed.claimed, true);
    assert.equal(resumed.resumeDelivery, true);
    assert.equal(await hasActiveTelegramUpdateTaskLease(db, updateId, "execution-owner"), false);
    assert.equal(await hasActiveTelegramUpdateTaskLease(db, updateId, "recovery-owner"), true);
    assert.equal(resumed.task.next_part_index, 1);
    assert.deepEqual(resumed.task.telegram_message_ids, [456]);

    assert.equal(await advanceTelegramUpdateDelivery(db, updateId, "recovery-owner", 1, 457), true);
    assert.equal(await completeTelegramUpdateTask(db, updateId, "recovery-owner"), true);
    const completed = await getTelegramUpdateTask(db, updateId);
    assert.equal(completed.status, "completed");
    assert.equal(await hasActiveTelegramUpdateTaskLease(db, updateId, "recovery-owner"), false);
    assert.equal(completed.response_parts, null);
    assert.deepEqual(completed.telegram_message_ids, [456, 457]);
    const duplicateCompleted = await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, token: "must-not-reexecute-completed",
    });
    assert.equal(duplicateCompleted.claimed, false);
    assert.equal(duplicateCompleted.terminal, true);
    assert.equal(duplicateCompleted.failed, false);
    assert.deepEqual(await listRecoverableTelegramUpdateTasks(db), []);

    // If execution crashes before a response is prepared, side effects are
    // unknowable. The stale task must become terminal rather than rerunning /ask or /search.
    const uncertainUpdateId = updateId + 1;
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(uncertainUpdateId).run();
    assert.equal((await claimTelegramUpdate(db, uncertainUpdateId)).claimed, true);
    const executing = await claimTelegramUpdateTask(db, {
      updateId: uncertainUpdateId, chatId: 12345, commandName: "search",
      persistHistory: true, token: "uncertain-execution",
    });
    assert.equal(executing.claimed, true);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(uncertainUpdateId).run();

    const abandoned = await claimTelegramUpdateTask(db, {
      updateId: uncertainUpdateId, chatId: 12345, token: "must-not-reexecute",
    });
    assert.equal(abandoned.claimed, false);
    assert.equal(abandoned.terminal, true);
    assert.equal(abandoned.failed, true);
    assert.equal(abandoned.task.status, "failed");
    assert.equal(abandoned.task.lease_token, null);

    const duplicateAbandoned = await claimTelegramUpdateTask(db, {
      updateId: uncertainUpdateId, chatId: 12345, token: "third-owner",
    });
    assert.equal(duplicateAbandoned.terminal, true);
    assert.equal(duplicateAbandoned.failed, true);
    assert.equal(duplicateAbandoned.claimed, false);

    assert.equal((await claimTelegramUpdate(db, pendingUpdateId)).claimed, true);
    const pending = await claimTelegramUpdateTask(db, {
      updateId: pendingUpdateId, chatId: 12345, commandName: "summary",
      persistHistory: false, token: "pending-delivery",
    });
    assert.equal(pending.claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(db, pendingUpdateId, "pending-delivery", ["Still pending"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, pendingUpdateId, "pending-delivery"));

    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET updated_at = NOW() - INTERVAL '8 days' WHERE update_id IN (?, ?, ?)"
    ).bind(updateId, uncertainUpdateId, pendingUpdateId).run();
    await db.prepare(
      "UPDATE mib_telegram_update_receipts SET updated_at = NOW() - INTERVAL '8 days' WHERE update_id IN (?, ?, ?)"
    ).bind(updateId, uncertainUpdateId, pendingUpdateId).run();

    assert.equal(await pruneTelegramUpdateTasks(db, { limit: 10 }), 2);
    assert.equal(await getTelegramUpdateTask(db, updateId), null);
    assert.equal(await getTelegramUpdateTask(db, uncertainUpdateId), null);
    assert.equal((await getTelegramUpdateTask(db, pendingUpdateId)).status, "delivering");
    assert.equal(await pruneIgnoredTelegramUpdates(db, { limit: 10 }), 2);
    assert.ok(await db.prepare(
      "SELECT update_id FROM mib_telegram_update_receipts WHERE update_id = ?"
    ).bind(pendingUpdateId).first());
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?, ?)").bind(updateId, updateId + 1, pendingUpdateId).run();
    await db.close();
  }
});



test("task completion releases an ordinary lock but preserves an active history Workflow lock", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const ordinaryUpdateId = 900000000000221;
  const noResponseUpdateId = ordinaryUpdateId + 1;
  const askUpdateId = ordinaryUpdateId + 2;
  const chatId = -9000000000221;
  const ordinaryToken = "ordinary-completion-lock";
  const noResponseToken = "no-response-completion-lock";
  const askToken = "ask-workflow-completion-lock";
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'private', 'Ask completion lock test')").bind(chatId).run();

    for (const updateId of [ordinaryUpdateId, noResponseUpdateId, askUpdateId]) {
      await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
      assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    }

    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(ordinaryToken, Date.now() + 60_000).run();
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: ordinaryUpdateId, chatId: 12345, processingLockToken: ordinaryToken, token: "ordinary-execution",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(db, ordinaryUpdateId, "ordinary-execution", ["Done"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, ordinaryUpdateId, "ordinary-execution"));
    assert.equal(await advanceTelegramUpdateDelivery(db, ordinaryUpdateId, "ordinary-execution", 0, 9001), true);
    assert.equal(await completeTelegramUpdateTask(db, ordinaryUpdateId, "ordinary-execution"), true);
    assert.equal(await db.prepare("SELECT token FROM mib_processing_lock WHERE id = 1").first(), null);

    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(noResponseToken, Date.now() + 60_000).run();
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: noResponseUpdateId, chatId: 12345, processingLockToken: noResponseToken, token: "no-response-execution",
    })).claimed, true);
    assert.equal(await completeTelegramUpdateTaskWithoutResponse(db, noResponseUpdateId, "no-response-execution"), true);
    assert.equal(await db.prepare("SELECT token FROM mib_processing_lock WHERE id = 1").first(), null);

    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(askToken, Date.now() + 60_000).run();
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: askUpdateId, chatId, commandName: "ask", processingLockToken: askToken, token: "ask-ack-execution",
    })).claimed, true);
    const job = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 2201,
      requesterUserId: null,
      question: "Analyze the saved history",
      processingLockToken: askToken,
      telegramUpdateId: askUpdateId,
    });
    assert.equal(job.status, "queued");
    assert.equal(await prepareTelegramUpdateResponse(db, askUpdateId, "ask-ack-execution", ["Accepted"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, askUpdateId, "ask-ack-execution"));
    assert.equal(await advanceTelegramUpdateDelivery(db, askUpdateId, "ask-ack-execution", 0, 9002), true);
    assert.equal(await completeTelegramUpdateTask(db, askUpdateId, "ask-ack-execution"), true);
    const preserved = await db.prepare("SELECT token FROM mib_processing_lock WHERE id = 1").first();
    assert.equal(preserved.token, askToken);
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?, ?)").bind(
      ordinaryUpdateId, noResponseUpdateId, askUpdateId,
    ).run().catch(() => {});
    await db.close();
  }
});

test("scheduled recovery terminalizes expired execution-only tasks without replaying them", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000180;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    const execution = await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, commandName: "ask", persistHistory: false,
      token: "orphaned-execution",
    });
    assert.equal(execution.claimed, true);

    assert.equal(await failExpiredTelegramUpdateTasks(db), 0);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(updateId).run();

    assert.equal(await failExpiredTelegramUpdateTasks(db), 1);
    const failed = await getTelegramUpdateTask(db, updateId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.lease_token, null);
    assert.equal(failed.lease_until, null);
    assert.match(failed.last_error, /Execution lease expired/);
    assert.equal(await failExpiredTelegramUpdateTasks(db), 0);

    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET updated_at = NOW() - INTERVAL '8 days' WHERE update_id = ?"
    ).bind(updateId).run();
    assert.equal(await pruneTelegramUpdateTasks(db), 1);
    assert.equal(await getTelegramUpdateTask(db, updateId), null);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.close();
  }
});

test("expired Telegram task owners cannot prepare, advance, fail, or complete work", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const baseId = 900000000000100;
  const updateIds = [baseId, baseId + 1, baseId + 2];
  try {
    await initializePostgresDatabase(db);
    for (const updateId of updateIds) {
      await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
      assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    }

    const [execution, prepared, delivering] = updateIds;
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: execution, chatId: 12345, token: "expired-execution-owner",
    })).claimed, true);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(execution).run();

    assert.equal(await prepareTelegramUpdateResponse(db, execution, "expired-execution-owner", ["late response"]), false);
    assert.equal(await completeTelegramUpdateTaskWithoutResponse(db, execution, "expired-execution-owner"), false);
    assert.equal(await markTelegramUpdateTaskFailed(db, execution, "expired-execution-owner", "late failure"), false);
    const abandoned = await claimTelegramUpdateTask(db, {
      updateId: execution, chatId: 12345, token: "new-observer",
    });
    assert.equal(abandoned.terminal, true);
    assert.equal(abandoned.failed, true);

    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: prepared, chatId: 12345, token: "prepared-owner",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(db, prepared, "prepared-owner", ["prepared response"]), true);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(prepared).run();
    assert.equal(await claimTelegramUpdateTaskDelivery(db, prepared, "prepared-owner"), null);
    const preparedRecovery = await claimTelegramUpdateTask(db, {
      updateId: prepared, chatId: 12345, token: "prepared-recovery",
    });
    assert.equal(preparedRecovery.claimed, true);
    assert.equal(preparedRecovery.resumeDelivery, true);

    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: delivering, chatId: 12345, token: "delivery-owner",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(db, delivering, "delivery-owner", ["part one"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, delivering, "delivery-owner"));
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(delivering).run();

    assert.equal(await advanceTelegramUpdateDelivery(db, delivering, "delivery-owner", 0, 8801), false);
    assert.equal(await completeTelegramUpdateTask(db, delivering, "delivery-owner"), false);
    assert.equal(await markTelegramUpdateTaskFailed(db, delivering, "delivery-owner", "late failure"), false);
    const deliveryRecovery = await claimTelegramUpdateTask(db, {
      updateId: delivering, chatId: 12345, token: "delivery-recovery",
    });
    assert.equal(deliveryRecovery.claimed, true);
    assert.equal(deliveryRecovery.resumeDelivery, true);
    assert.equal(await advanceTelegramUpdateDelivery(db, delivering, "delivery-recovery", 0, 8802), true);
    assert.equal(await completeTelegramUpdateTask(db, delivering, "delivery-recovery"), true);

    const [executionState, preparedState, deliveryState] = await Promise.all(updateIds.map(
      updateId => getTelegramUpdateTask(db, updateId),
    ));
    assert.equal(executionState.status, "failed");
    assert.equal(preparedState.status, "delivering");
    assert.equal(deliveryState.status, "completed");
    assert.deepEqual(deliveryState.telegram_message_ids, [8802]);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ANY(?::bigint[])").bind(updateIds).run();
    await db.close();
  }
});








test("processing deadline creates a bounded error response instead of abandoning the request", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000250;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM command_reply_templates WHERE command_key = 'processing_deadline'").run();
    await db.prepare(
      "INSERT INTO command_reply_templates (command_key, template, updated_by) VALUES ('processing_deadline', ?, 1)"
    ).bind("Настраиваемый ответ о превышении времени обработки.").run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    const processingLockToken = "processing-lock-for-timeout";
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(processingLockToken, Date.now() + 60_000).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, processingLockToken, token: "expired-processing-owner",
    })).claimed, true);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET processing_deadline_at = NOW() - INTERVAL '1 second', " +
      "lease_until = NOW() + INTERVAL '5 minutes' WHERE update_id = ?"
    ).bind(updateId).run();

    assert.equal(await failExpiredTelegramUpdateTasks(db), 1);
    const prepared = await getTelegramUpdateTask(db, updateId);
    assert.equal(prepared.status, "prepared");
    assert.equal(prepared.last_error, "Processing deadline expired");
    assert.equal(prepared.lease_token, "expired-processing-owner");
    assert.equal(prepared.processing_lock_token, null);
    assert.equal(await db.prepare(
      "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ?"
    ).bind(processingLockToken).first(), null);
    assert.equal(prepared.next_part_index, 0);
    assert.deepEqual(prepared.response_parts, [
      "Настраиваемый ответ о превышении времени обработки.",
    ]);
    assert.ok(new Date(prepared.delivery_deadline_at).getTime() > Date.now());
    assert.deepEqual(await listRecoverableTelegramUpdateTasks(db), [updateId]);

    const recovery = await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, token: "timeout-response-delivery",
    });
    assert.equal(recovery.claimed, true);
    assert.equal(recovery.resumeDelivery, true);
    assert.equal(recovery.task.status, "delivering");
    assert.equal(await advanceTelegramUpdateDelivery(
      db, updateId, "timeout-response-delivery", 0, 8850,
    ), true);
    assert.equal(await completeTelegramUpdateTask(db, updateId, "timeout-response-delivery"), true);
  } finally {
    await db.prepare("DELETE FROM command_reply_templates WHERE command_key = 'processing_deadline'").run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = 'processing-lock-for-timeout'").run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.close();
  }
});

test("late model responses use the Creator-configured processing deadline message", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000251;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM command_reply_templates WHERE command_key = 'processing_deadline'").run();
    await db.prepare(
      "INSERT INTO command_reply_templates (command_key, template, updated_by) VALUES ('processing_deadline', ?, 1)"
    ).bind("Пользовательская реплика для слишком долгого ответа.").run();
    await db.prepare("DELETE FROM mib_telegram_update_tasks WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, token: "late-model-response-owner",
    })).claimed, true);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET processing_deadline_at = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(updateId).run();

    assert.equal(await prepareTelegramUpdateDeadlineFailureResponse(
      db, updateId, "late-model-response-owner",
    ), true);
    const task = await getTelegramUpdateTask(db, updateId);
    assert.equal(task.status, "prepared");
    assert.deepEqual(task.response_parts, ["Пользовательская реплика для слишком долгого ответа."]);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_tasks WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM command_reply_templates WHERE command_key = 'processing_deadline'").run();
    await db.close();
  }
});

test("absolute Telegram delivery deadline terminalizes a task even while its lease is active", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000240;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, token: "deadline-owner",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(db, updateId, "deadline-owner", ["Late part"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, updateId, "deadline-owner"));
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET delivery_deadline_at = NOW() - INTERVAL '1 second', " +
      "lease_until = NOW() + INTERVAL '5 minutes' WHERE update_id = ?"
    ).bind(updateId).run();

    assert.equal(await hasActiveTelegramUpdateTaskLease(db, updateId, "deadline-owner"), false);
    assert.equal(await failExpiredTelegramUpdateTasks(db), 1);
    const expired = await getTelegramUpdateTask(db, updateId);
    assert.equal(expired.status, "blocked");
    assert.equal(expired.lease_token, null);
    assert.equal(expired.response_parts[0], "Late part");
    assert.equal(expired.next_part_index, 0);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.close();
  }
});

test("Telegram retry_after is stored separately from the delivery lease and blocks early recovery", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000220;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, commandName: "stats", persistHistory: false,
      token: "retry-schedule-owner",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(
      db, updateId, "retry-schedule-owner", ["Retry this response"],
    ), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, updateId, "retry-schedule-owner"));

    assert.equal(await deferTelegramUpdateTaskDelivery(
      db, updateId, "retry-schedule-owner", new Error("Telegram rate limit"), 5,
    ), true);
    const deferred = await getTelegramUpdateTask(db, updateId);
    assert.equal(deferred.status, "delivering");
    assert.equal(deferred.lease_token, "retry-schedule-owner");
    assert.match(deferred.last_error, /Telegram rate limit/);
    assert.ok(await db.prepare(
      "SELECT update_id FROM mib_telegram_update_tasks WHERE update_id = ? " +
      "AND lease_until <= NOW() AND next_attempt_at > NOW() + INTERVAL '4 seconds'"
    ).bind(updateId).first());
    assert.deepEqual(await listRecoverableTelegramUpdateTasks(db), []);

    const earlyDuplicate = await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, token: "must-wait-for-retry-after",
    });
    assert.equal(earlyDuplicate.claimed, false);
    assert.equal(earlyDuplicate.inProgress, true);

    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(updateId).run();
    assert.deepEqual(await listRecoverableTelegramUpdateTasks(db), [updateId]);
    const resumed = await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, token: "retry-schedule-recovery",
    });
    assert.equal(resumed.claimed, true);
    assert.equal(resumed.resumeDelivery, true);
    assert.equal(resumed.task.next_attempt_at, null);
    assert.equal(await advanceTelegramUpdateDelivery(
      db, updateId, "retry-schedule-recovery", 0, 8820,
    ), true);
    assert.equal(await completeTelegramUpdateTask(db, updateId, "retry-schedule-recovery"), true);
    const completed = await getTelegramUpdateTask(db, updateId);
    assert.equal(completed.status, "completed");
    assert.equal(completed.last_error, null);
    assert.equal(completed.next_attempt_at, null);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.close();
  }
});



test("expired Telegram execution tasks do not release a still-active linked history Workflow lock", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const baseId = 900000000000310;
  const chatId = -9000000000000310;
  const cases = [
    { updateId: baseId, token: "history-lock-cleanup-path", path: "cleanup" },
    { updateId: baseId + 1, token: "history-lock-claim-path", path: "claim" },
  ];
  try {
    await initializePostgresDatabase(db);
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Expired linked history lock test') ON CONFLICT(chat_id) DO NOTHING").bind(chatId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();

    for (const item of cases) {
      await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(item.updateId).run();
      assert.equal((await claimTelegramUpdate(db, item.updateId)).claimed, true);
      await db.prepare(
        "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
      ).bind(item.token, Date.now() + 60_000).run();

      assert.equal((await claimTelegramUpdateTask(db, {
        updateId: item.updateId, chatId, commandName: "ask",
        persistHistory: false, processingLockToken: item.token, token: `telegram-${item.updateId}`,
      })).claimed, true);
      const job = await createHistoryAnalysisJob(db, {
        chatId, requestMessageId: item.updateId,
        requesterUserId: null, question: "analyse history",
        processingLockToken: item.token, telegramUpdateId: item.updateId,
      });
      assert.ok(job.id);

      // The webhook acknowledgement task's five-minute processing deadline has
      // elapsed, but its linked Workflow is already in the separate 30-second
      // report-delivery stage and still owns the same global lock.
      await db.prepare(
        "UPDATE history_analysis_jobs SET status = 'sending', " +
        "processing_deadline_at = NOW() - INTERVAL '1 second', " +
        "delivery_deadline_at = NOW() + INTERVAL '20 seconds' WHERE id = ?"
      ).bind(job.id).run();
      await db.prepare(
        "UPDATE mib_telegram_update_tasks SET processing_deadline_at = NOW() - INTERVAL '1 second' " +
        "WHERE update_id = ?"
      ).bind(item.updateId).run();

      if (item.path === "cleanup") {
        assert.equal(await failExpiredTelegramUpdateTasks(db), 1);
      } else {
        const terminal = await claimTelegramUpdateTask(db, {
          updateId: item.updateId, chatId, token: "duplicate-webhook-observer",
        });
        assert.equal(terminal.terminal, true);
        assert.equal(terminal.failed, true);
      }

      const lock = await db.prepare(
        "SELECT token FROM mib_processing_lock WHERE id = 1"
      ).first();
      assert.equal(lock?.token, item.token, "an active linked Workflow must retain its global lock");
      const activeJob = await db.prepare(
        "SELECT processing_lock_token, status FROM history_analysis_jobs WHERE id = ?"
      ).bind(job.id).first();
      assert.equal(activeJob.status, "sending");
      assert.equal(activeJob.processing_lock_token, item.token);

      await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(item.token).run();
      await db.prepare("UPDATE history_analysis_jobs SET status = 'failed', processing_lock_token = NULL WHERE id = ?").bind(job.id).run();
    }
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run().catch(() => {});
    await db.prepare("DELETE FROM history_analysis_jobs WHERE telegram_update_id IN (?, ?)").bind(baseId, baseId + 1).run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?)").bind(baseId, baseId + 1).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.close();
  }
});


test("a recovered history Workflow can complete its original webhook task without releasing its lock", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const chatId = -9000000000792;
  const updateId = 900000000000792;
  const requestMessageId = 792;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Recovered task completion test')"
    ).bind(chatId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    const lockToken = "recovered-history-task-lock";
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(lockToken, Date.now() + 5 * 60 * 1000).run();
    const task = await claimTelegramUpdateTask(db, {
      updateId, chatId, commandName: "ask", processingDeadlineMs: 5 * 60 * 1000,
      processingLockToken: lockToken, token: "original-history-task-owner",
    });
    assert.equal(task.claimed, true);
    const job = await createHistoryAnalysisJob(db, {
      chatId, requestMessageId, question: "Analyze the full history",
      processingLockToken: lockToken, telegramUpdateId: updateId,
    });
    assert.equal(await completeTelegramUpdateTaskForHistoryJob(db, updateId, job.id), false);
    await db.prepare(
      "UPDATE history_analysis_jobs SET workflow_run_id = 'recovered-run' WHERE id = ?"
    ).bind(job.id).run();

    assert.equal(await completeTelegramUpdateTaskForHistoryJob(db, updateId, job.id), true);
    assert.equal((await getTelegramUpdateTask(db, updateId)).status, "completed");
    assert.equal((await db.prepare("SELECT token FROM mib_processing_lock WHERE id = 1").first()).token, lockToken);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_tasks WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = 'recovered-history-task-lock'").run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});


test("terminal Telegram delivery failure releases ordinary locks but preserves active history Workflow locks", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const ordinaryChatId = -9000000000793;
  const historyChatId = -9000000000794;
  const ordinaryUpdateId = 900000000000793;
  const historyUpdateId = 900000000000794;
  try {
    await initializePostgresDatabase(db);
    for (const [chatId, title] of [
      [ordinaryChatId, "Ordinary terminal delivery test"],
      [historyChatId, "History terminal delivery test"],
    ]) {
      await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
      await db.prepare(
        "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', ?)"
      ).bind(chatId, title).run();
    }

    const ordinaryLock = "ordinary-terminal-delivery-lock";
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(ordinaryLock, Date.now() + 5 * 60 * 1000).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(ordinaryUpdateId).run();
    assert.equal((await claimTelegramUpdate(db, ordinaryUpdateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: ordinaryUpdateId, chatId: ordinaryChatId, commandName: "stats",
      processingLockToken: ordinaryLock, token: "ordinary-terminal-task",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(db, ordinaryUpdateId, "ordinary-terminal-task", ["Reply"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, ordinaryUpdateId, "ordinary-terminal-task"));
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET delivery_deadline_at = NOW() + INTERVAL '1 second' WHERE update_id = ?"
    ).bind(ordinaryUpdateId).run();
    assert.equal(await deferTelegramUpdateTaskDelivery(
      db, ordinaryUpdateId, "ordinary-terminal-task", new Error("rate limited"), 5,
    ), true);
    const ordinaryBlocked = await getTelegramUpdateTask(db, ordinaryUpdateId);
    assert.equal(ordinaryBlocked.status, "blocked");
    assert.deepEqual(ordinaryBlocked.response_parts, ["Reply"]);
    assert.equal(await db.prepare("SELECT token FROM mib_processing_lock WHERE id = 1").first(), null);

    const historyLock = "history-terminal-delivery-lock";
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(historyLock, Date.now() + 5 * 60 * 1000).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(historyUpdateId).run();
    assert.equal((await claimTelegramUpdate(db, historyUpdateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: historyUpdateId, chatId: historyChatId, commandName: "ask",
      processingDeadlineMs: 5 * 60 * 1000,
      processingLockToken: historyLock, token: "history-terminal-task",
    })).claimed, true);
    const job = await createHistoryAnalysisJob(db, {
      chatId: historyChatId, requestMessageId: 794, question: "Analyze the history",
      processingLockToken: historyLock, telegramUpdateId: historyUpdateId,
    });
    assert.equal(await prepareTelegramUpdateResponse(db, historyUpdateId, "history-terminal-task", ["Accepted"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, historyUpdateId, "history-terminal-task"));
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET delivery_deadline_at = NOW() + INTERVAL '1 second' WHERE update_id = ?"
    ).bind(historyUpdateId).run();
    assert.equal(await deferTelegramUpdateTaskDelivery(
      db, historyUpdateId, "history-terminal-task", new Error("rate limited"), 5,
    ), true);
    const historyBlocked = await getTelegramUpdateTask(db, historyUpdateId);
    assert.equal(historyBlocked.status, "blocked");
    assert.deepEqual(historyBlocked.response_parts, ["Accepted"]);
    assert.equal((await db.prepare("SELECT token FROM mib_processing_lock WHERE id = 1").first()).token, historyLock);
    assert.ok(await db.prepare("SELECT id FROM history_analysis_jobs WHERE id = ?").bind(job.id).first());
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_tasks WHERE update_id IN (?, ?)").bind(ordinaryUpdateId, historyUpdateId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?)").bind(ordinaryUpdateId, historyUpdateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token IN (?, ?)").bind("ordinary-terminal-delivery-lock", "history-terminal-delivery-lock").run();
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(ordinaryChatId, historyChatId).run();
    await db.close();
  }
});


test("Creator Control Center can retry the oldest blocked delivery and cancel another without exposing task text", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const chatId = -9000000000870;
  const firstUpdateId = 900000000000870;
  const secondUpdateId = firstUpdateId + 1;
  const actorId = "123456789";
  const initialLock = "control-delivery-action-lock";
  const cancelLock = "control-delivery-cancel-lock";

  async function createBlockedTask(updateId, token) {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId, commandName: "ask", token,
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(db, updateId, token, [
      "Already confirmed fragment",
      "Unconfirmed fragment that may have reached Telegram",
    ]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, updateId, token));
    assert.equal(await advanceTelegramUpdateDelivery(db, updateId, token, 0, 9900870 + updateId % 10), true);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'blocked', lease_token = NULL, lease_until = NULL, " +
      "processing_lock_token = NULL, next_attempt_at = NULL, " +
      "delivery_deadline_at = NOW() - INTERVAL '1 second', last_error = 'private Telegram error details' " +
      "WHERE update_id = ?"
    ).bind(updateId).run();
  }

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Control delivery actions test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Control delivery actions test', ?)"
    ).bind(chatId, actorId).run();

    await createBlockedTask(firstUpdateId, "control-first-task");
    await createBlockedTask(secondUpdateId, "control-second-task");

    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(initialLock, Date.now() + 5 * 60 * 1000).run();

    const wrongOwner = await retryBlockedTelegramUpdateTaskFromControl(db, firstUpdateId, {
      processingLockToken: "not-the-lock-owner",
      actorTelegramId: actorId,
    });
    assert.equal(wrongOwner.retried, false);
    assert.equal(wrongOwner.reason, "not_owner");

    const outOfOrder = await retryBlockedTelegramUpdateTaskFromControl(db, secondUpdateId, {
      processingLockToken: initialLock,
      actorTelegramId: actorId,
    });
    assert.equal(outOfOrder.retried, false);
    assert.equal(outOfOrder.reason, "not_oldest_blocked_task");

    const retried = await retryBlockedTelegramUpdateTaskFromControl(db, firstUpdateId, {
      processingLockToken: initialLock,
      actorTelegramId: actorId,
    });
    assert.equal(retried.retried, true);
    assert.equal(retried.completedParts, 1);
    assert.equal(retried.totalParts, 2);
    assert.equal(retried.attemptCount, 2);

    const resumed = await getTelegramUpdateTask(db, firstUpdateId);
    assert.equal(resumed.status, "prepared");
    assert.equal(resumed.next_part_index, 1);
    assert.deepEqual(resumed.telegram_message_ids, [9900870]);
    assert.deepEqual(resumed.response_parts, [
      "Already confirmed fragment",
      "Unconfirmed fragment that may have reached Telegram",
    ]);

    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(cancelLock, Date.now() + 5 * 60 * 1000).run();

    const cancelled = await cancelBlockedTelegramUpdateTaskFromControl(db, secondUpdateId, {
      processingLockToken: cancelLock,
      actorTelegramId: actorId,
    });
    assert.equal(cancelled.cancelled, true);
    const terminal = await getTelegramUpdateTask(db, secondUpdateId);
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.response_parts, null);
    assert.equal(terminal.last_error, "Manually cancelled by Creator");

    const audit = await db.prepare(
      "SELECT action FROM control_audit_events WHERE actor_telegram_id = ? AND chat_id = ? " +
      "AND action IN ('telegram_delivery_retried', 'telegram_delivery_cancelled') ORDER BY id ASC"
    ).bind(actorId, chatId).all();
    assert.deepEqual((audit.results || []).map(row => row.action), [
      "telegram_delivery_retried",
      "telegram_delivery_cancelled",
    ]);

    const journal = await db.prepare(
      "SELECT event_type FROM mib_operation_events WHERE chat_id = ? " +
      "AND event_type IN ('telegram_delivery_retried', 'telegram_delivery_cancelled') ORDER BY id ASC"
    ).bind(chatId).all();
    assert.deepEqual((journal.results || []).map(row => row.event_type), [
      "telegram_delivery_retried",
      "telegram_delivery_cancelled",
    ]);
  } finally {
    await db.prepare("DELETE FROM mib_operation_events WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM control_audit_events WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_tasks WHERE update_id IN (?, ?)").bind(firstUpdateId, secondUpdateId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?)").bind(firstUpdateId, secondUpdateId).run().catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token IN (?, ?)").bind(initialLock, cancelLock).run().catch(() => {});
    await db.close();
  }
});
