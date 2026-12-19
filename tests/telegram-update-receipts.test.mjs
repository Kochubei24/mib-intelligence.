import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { isIgnoredTelegramUpdate, recordIgnoredTelegramUpdate, pruneIgnoredTelegramUpdates } from "../src/telegram-update-receipts.js";

const databaseUrl = process.env.DATABASE_URL;

test("busy Telegram updates remain ignored after redelivery and expire after seven days", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const updateId = 900000000000001;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_ignored_telegram_updates WHERE update_id = ?").bind(updateId).run();
    assert.equal(await isIgnoredTelegramUpdate(db, updateId), false);
    assert.equal(await recordIgnoredTelegramUpdate(db, updateId), true);
    assert.equal(await recordIgnoredTelegramUpdate(db, updateId), true);
    assert.equal(await isIgnoredTelegramUpdate(db, updateId), true);

    await db.prepare(
      "UPDATE mib_ignored_telegram_updates SET created_at = NOW() - INTERVAL '8 days' WHERE update_id = ?"
    ).bind(updateId).run();
    assert.equal(await pruneIgnoredTelegramUpdates(db), 1);
    assert.equal(await isIgnoredTelegramUpdate(db, updateId), false);
  } finally {
    await db.prepare("DELETE FROM mib_ignored_telegram_updates WHERE update_id = ?").bind(updateId).run();
    await db.close();
  }
});
