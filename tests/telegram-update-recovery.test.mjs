import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { claimTelegramUpdate, markTelegramUpdateResponseDelivered, isTelegramUpdateProcessed } from "../src/telegram-update-receipts.js";
import {
  claimTelegramUpdateTask, prepareTelegramUpdateResponse, claimTelegramUpdateTaskDelivery,
  advanceTelegramUpdateDelivery, getTelegramUpdateTask, listRecoverableTelegramUpdateTasks,
  deferTelegramUpdateTaskDelivery,
} from "../src/telegram-update-tasks.js";
import { recoverPendingTelegramDeliveries } from "../src/telegram-update-recovery.js";
import { acquireProcessingLock, releaseProcessingLock } from "../src/processing-lock.js";


test("scheduled Telegram recovery terminalizes expired execution tasks even when no delivery is pending", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000080;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, commandName: "summary", token: "orphaned-summary",
    })).claimed, true);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(updateId).run();

    const result = await recoverPendingTelegramDeliveries(db, { DB: db }, { limit: 10 });
    assert.deepEqual(result, {
      found: 0, abandonedExecutions: 1, claimed: 0, completed: 0, skippedBusy: 0, failed: 0,
    });
    const task = await getTelegramUpdateTask(db, updateId);
    assert.equal(task.status, "failed");
    assert.equal(task.lease_token, null);
    assert.equal(task.lease_until, null);
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?)").bind(updateId, updateId + 1).run();
    await db.close();
  }
});

test("Telegram recovery resumes only uncheckpointed response fragments under the global lock", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000040;
  const earlierUpdateId = updateId - 1;
  const originalFetch = globalThis.fetch;
  const sentPayloads = [];
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?)").bind(updateId, earlierUpdateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();

    assert.equal((await claimTelegramUpdate(db, earlierUpdateId)).claimed, true);
    const earlierExecution = await claimTelegramUpdateTask(db, {
      updateId: earlierUpdateId,
      chatId: 12345,
      commandName: "ask",
      persistHistory: false,
      token: "earlier-active-execution",
    });
    assert.equal(earlierExecution.claimed, true);

    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    const execution = await claimTelegramUpdateTask(db, {
      updateId,
      chatId: 12345,
      replyToMessageId: 987,
      commandName: "stats",
      persistHistory: false,
      token: "original-execution",
    });
    assert.equal(execution.claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(
      db, updateId, "original-execution", ["Already delivered", "Must be resumed"],
    ), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, updateId, "original-execution"));

    // Simulate Telegram accepting the first fragment and Neon committing its checkpoint.
    assert.equal(await markTelegramUpdateResponseDelivered(db, updateId), true);
    assert.equal(await advanceTelegramUpdateDelivery(db, updateId, "original-execution", 0, 701), true);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(updateId).run();

    globalThis.fetch = async (_url, init) => {
      sentPayloads.push(JSON.parse(init.body));
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            message_id: 702,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 12345, type: "private" },
            text: "Must be resumed",
          },
        }),
      };
    };

    // A newer expired delivery must not overtake an earlier active execution.
    assert.deepEqual(await listRecoverableTelegramUpdateTasks(db), []);
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(earlierUpdateId).run();
    // An expired execution is not replayed and no longer blocks a later safe delivery.
    assert.deepEqual(await listRecoverableTelegramUpdateTasks(db), [updateId]);

    // A new request cannot take the slot while this reply is pending; the lock
    // acquisition also terminalizes the abandoned execution task.
    assert.equal(await acquireProcessingLock(db), null);
    assert.equal((await getTelegramUpdateTask(db, earlierUpdateId)).status, "failed");
    const heldLock = await acquireProcessingLock(
      db, undefined, undefined, { allowPendingTelegramTasks: true },
    );
    assert.ok(heldLock);
    const deferred = await recoverPendingTelegramDeliveries(
      db, { DB: db, TELEGRAM_BOT_TOKEN: "test-token" }, { limit: 10 },
    );
    assert.deepEqual(deferred, {
      found: 1, abandonedExecutions: 0, claimed: 0, completed: 0, skippedBusy: 1, failed: 0,
    });
    assert.equal(sentPayloads.length, 0);
    await releaseProcessingLock(db, heldLock);

    const recovered = await recoverPendingTelegramDeliveries(
      db, { DB: db, TELEGRAM_BOT_TOKEN: "test-token" }, { limit: 10 },
    );
    assert.deepEqual(recovered, {
      found: 1, abandonedExecutions: 0, claimed: 1, completed: 1, skippedBusy: 0, failed: 0,
    });
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].text, "Must be resumed");
    assert.equal(sentPayloads[0].reply_parameters, undefined);

    const completed = await getTelegramUpdateTask(db, updateId);
    assert.equal(completed.status, "completed");
    assert.equal(completed.response_parts, null);
    assert.equal(completed.next_part_index, 2);
    assert.deepEqual(completed.telegram_message_ids, [701, 702]);
    assert.equal(await isTelegramUpdateProcessed(db, updateId), true);
  } finally {
    globalThis.fetch = originalFetch;
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?)").bind(updateId, earlierUpdateId).run();
    await db.close();
  }
});


test("Telegram recovery renews the global processing lock while delivery is in flight", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000081;
  const originalFetch = globalThis.fetch;
  let notifyFetchStarted;
  let releaseFetch;
  const fetchStarted = new Promise(resolve => { notifyFetchStarted = resolve; });
  const fetchGate = new Promise(resolve => { releaseFetch = resolve; });
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, commandName: "stats", persistHistory: false,
      token: "original-recovery-heartbeat",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(
      db, updateId, "original-recovery-heartbeat", ["A delayed Telegram response"],
    ), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, updateId, "original-recovery-heartbeat"));
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(updateId).run();

    globalThis.fetch = async () => {
      notifyFetchStarted();
      await fetchGate;
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            message_id: 781,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 12345, type: "private" },
            text: "A delayed Telegram response",
          },
        }),
      };
    };

    const recoveryPromise = recoverPendingTelegramDeliveries(
      db, { DB: db, TELEGRAM_BOT_TOKEN: "test-token" },
      { limit: 1, heartbeatIntervalMs: 10 },
    );
    await fetchStarted;
    const initialLock = await db.prepare(
      "SELECT lease_until FROM mib_processing_lock WHERE id = 1"
    ).first();
    await new Promise(resolve => setTimeout(resolve, 60));
    const renewedLock = await db.prepare(
      "SELECT lease_until FROM mib_processing_lock WHERE id = 1"
    ).first();
    assert.ok(Number(renewedLock.lease_until) > Number(initialLock.lease_until),
      "the recovery heartbeat must extend the global processing lease");

    releaseFetch();
    const result = await recoveryPromise;
    assert.equal(result.completed, 1);
    assert.equal((await getTelegramUpdateTask(db, updateId)).status, "completed");
  } finally {
    releaseFetch?.();
    globalThis.fetch = originalFetch;
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.close();
  }
});


test("Telegram 429 recovery persists retry_after and does not retry before the server deadline", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000082;
  const originalFetch = globalThis.fetch;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId: 12345, commandName: "stats", persistHistory: false,
      token: "original-429-delivery",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(
      db, updateId, "original-429-delivery", ["A rate-limited response"],
    ), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, updateId, "original-429-delivery"));
    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?"
    ).bind(updateId).run();

    globalThis.fetch = async () => ({
      ok: false,
      status: 429,
      text: async () => JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: 5 },
      }),
    });

    const result = await recoverPendingTelegramDeliveries(
      db, { DB: db, TELEGRAM_BOT_TOKEN: "test-token" }, { limit: 1 },
    );
    assert.deepEqual(result, {
      found: 1, abandonedExecutions: 0, claimed: 1, completed: 0,
      skippedBusy: 0, failed: 1,
    });
    const deferred = await getTelegramUpdateTask(db, updateId);
    assert.equal(deferred.status, "delivering");
    const diagnostic = JSON.parse(deferred.last_error);
    assert.equal(diagnostic.type, "telegram_api");
    assert.equal(diagnostic.message.includes("Too Many Requests"), true);
    assert.equal(diagnostic.httpStatus, 429);
    assert.equal(diagnostic.errorCode, 429);
    assert.equal(diagnostic.retryAfterSeconds, 5);
    assert.equal(diagnostic.migrateToChatId, null);
    assert.ok(await db.prepare(
      "SELECT update_id FROM mib_telegram_update_tasks WHERE update_id = ? " +
      "AND lease_until <= NOW() AND next_attempt_at > NOW() + INTERVAL '4 seconds'"
    ).bind(updateId).first());
    assert.deepEqual(await listRecoverableTelegramUpdateTasks(db), []);
    const longRetryUpdateId = updateId + 1;
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(longRetryUpdateId).run();
    assert.equal((await claimTelegramUpdate(db, longRetryUpdateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: longRetryUpdateId, chatId: 12345, token: "long-retry-owner",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(
      db, longRetryUpdateId, "long-retry-owner", ["Retry cannot fit"],
    ), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, longRetryUpdateId, "long-retry-owner"));
    assert.equal(await deferTelegramUpdateTaskDelivery(
      db, longRetryUpdateId, "long-retry-owner", new Error("Retry exceeds deadline"), 45,
    ), false);
    const terminalRetry = await getTelegramUpdateTask(db, longRetryUpdateId);
    assert.equal(terminalRetry.status, "blocked");
    assert.equal(terminalRetry.lease_token, null);
    assert.deepEqual(terminalRetry.response_parts, ["Retry cannot fit"]);
  } finally {
    globalThis.fetch = originalFetch;
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?)").bind(updateId, updateId + 1).run();
    await db.close();
  }
});

