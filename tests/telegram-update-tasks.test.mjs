import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { claimTelegramUpdate } from "../src/telegram-update-receipts.js";
import {
  claimTelegramUpdateTask, prepareTelegramUpdateResponse, claimTelegramUpdateTaskDelivery,
  advanceTelegramUpdateDelivery, completeTelegramUpdateTask, getTelegramUpdateTask,
  listRecoverableTelegramUpdateTasks, pruneTelegramUpdateTasks,
} from "../src/telegram-update-tasks.js";

test("Telegram update task resumes prepared response at the first uncheckpointed fragment", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000014;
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
    assert.equal(await advanceTelegramUpdateDelivery(db, updateId, "execution-owner", 0, 456), true);
    await db.prepare("UPDATE mib_telegram_update_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE update_id = ?").bind(updateId).run();

    const resumed = await claimTelegramUpdateTask(db, { updateId, chatId: 12345, token: "recovery-owner" });
    assert.equal(resumed.claimed, true);
    assert.equal(resumed.resumeDelivery, true);
    assert.equal(resumed.task.next_part_index, 1);
    assert.deepEqual(resumed.task.telegram_message_ids, [456]);

    assert.equal(await advanceTelegramUpdateDelivery(db, updateId, "recovery-owner", 1, 457), true);
    assert.equal(await completeTelegramUpdateTask(db, updateId, "recovery-owner"), true);
    const completed = await getTelegramUpdateTask(db, updateId);
    assert.equal(completed.status, "completed");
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

    await db.prepare(
      "UPDATE mib_telegram_update_tasks SET updated_at = NOW() - INTERVAL '8 days' WHERE update_id IN (?, ?)"
    ).bind(updateId, uncertainUpdateId).run();
    assert.equal(await pruneTelegramUpdateTasks(db, { limit: 10 }), 2);
    assert.equal(await getTelegramUpdateTask(db, updateId), null);
    assert.equal(await getTelegramUpdateTask(db, uncertainUpdateId), null);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?)").bind(updateId, updateId + 1).run();
    await db.close();
  }
});
