import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import {
  claimTelegramUpdate,
  completeTelegramUpdate,
  ignoreTelegramUpdate,
  releaseTelegramUpdateClaim,
  releaseTelegramUpdateClaimForRetry,
  markTelegramUpdateResponseDelivered,
  hasTelegramUpdateResponseDelivered,
  isTelegramUpdateProcessed,
  pruneIgnoredTelegramUpdates,
} from "../src/telegram-update-receipts.js";

function createReceiptDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      let params = [];
      const statement = {
        bind(...values) { params = values; return statement; },
        async first() {
          const [id] = params;
          if (sql.includes("INSERT INTO mib_telegram_update_receipts")) {
            const existing = rows.get(Number(id));
            if (!existing) {
              rows.set(Number(id), { status: "processing", leaseUntil: Date.now() + 1000, responseDelivered: false });
              return { update_id: Number(id) };
            }
            if (existing.status === "processing" && existing.leaseUntil <= Date.now()) {
              existing.leaseUntil = Date.now() + 1000;
              return { update_id: Number(id) };
            }
            return null;
          }
          if (sql.includes("SET status = 'processing', lease_until = NOW()")) {
            const row = rows.get(Number(id));
            if (!row || row.status !== "processing") return null;
            row.leaseUntil = Date.now();
            return { update_id: Number(id) };
          }
          if (sql.includes("response_delivered = TRUE")) {
            const row = rows.get(Number(id));
            return row?.responseDelivered ? { update_id: Number(id) } : null;
          }
          if (sql.includes("SELECT status, lease_until")) {
            const row = rows.get(Number(id));
            return row ? { status: row.status, lease_until: row.leaseUntil } : null;
          }
          if (sql.includes("SELECT update_id") && sql.includes("status IN")) {
            const row = rows.get(Number(id));
            return row && ["completed", "ignored"].includes(row.status) ? { update_id: Number(id) } : null;
          }
          return null;
        },
        async run() {
          const [id] = params;
          const row = rows.get(Number(id));
          if (!row || row.status !== "processing") return { meta: { changes: 0 } };
          if (sql.includes("SET response_delivered = TRUE")) {
            if (row.responseDelivered) return { meta: { changes: 0 } };
            row.responseDelivered = true;
          } else if (sql.includes("SET status = 'completed'")) {
            if (sql.includes("response_delivered = TRUE") && !row.responseDelivered) return { meta: { changes: 0 } };
            row.status = "completed";
          } else if (sql.includes("SET status = 'ignored'")) row.status = "ignored";
          else if (sql.includes("DELETE FROM mib_telegram_update_receipts")) {
            if (sql.includes("response_delivered = FALSE") && row.responseDelivered) return { meta: { changes: 0 } };
            rows.delete(Number(id));
          }
          else return { meta: { changes: 0 } };
          row.leaseUntil = null;
          return { meta: { changes: 1 } };
        },
      };
      return statement;
    },
  };
}

test("a completed Telegram update cannot be claimed or executed again", async () => {
  const db = createReceiptDb();
  const first = await claimTelegramUpdate(db, 1001);
  assert.deepEqual(first, { claimed: true, tracked: true });

  const duplicateDuringProcessing = await claimTelegramUpdate(db, 1001);
  assert.equal(duplicateDuringProcessing.claimed, false);
  assert.equal(duplicateDuringProcessing.inProgress, true);

  assert.equal(await completeTelegramUpdate(db, 1001), true);
  assert.equal(await isTelegramUpdateProcessed(db, 1001), true);

  const duplicateAfterCompletion = await claimTelegramUpdate(db, 1001);
  assert.equal(duplicateAfterCompletion.claimed, false);
  assert.equal(duplicateAfterCompletion.duplicate, true);
  assert.equal(duplicateAfterCompletion.status, "completed");
});

test("an interrupted processing claim can be released and retried", async () => {
  const db = createReceiptDb();
  assert.equal((await claimTelegramUpdate(db, 1002)).claimed, true);
  assert.equal(await releaseTelegramUpdateClaim(db, 1002), true);

  const retry = await claimTelegramUpdate(db, 1002);
  assert.equal(retry.claimed, true);
  assert.equal(retry.tracked, true);
});

test("retry release preserves the receipt and makes it reclaimable", async () => {
  const db = createReceiptDb();
  assert.equal((await claimTelegramUpdate(db, 1006)).claimed, true);
  assert.equal(await releaseTelegramUpdateClaimForRetry(db, 1006), true);
  assert.equal(db.rows.has(1006), true);
  assert.equal(db.rows.get(1006).status, "processing");
  assert.ok(db.rows.get(1006).leaseUntil <= Date.now());

  const retry = await claimTelegramUpdate(db, 1006);
  assert.equal(retry.claimed, true);
  assert.equal(retry.tracked, true);

  // A partial response marker must not make a still-delivering task terminal.
  assert.equal(await markTelegramUpdateResponseDelivered(db, 1006), true);
  assert.equal(await releaseTelegramUpdateClaimForRetry(db, 1006), true);
  assert.equal(db.rows.get(1006).status, "processing");
  assert.equal((await claimTelegramUpdate(db, 1006)).claimed, true);
});

test("a different update ignored while MIB is busy remains terminal", async () => {
  const db = createReceiptDb();
  assert.equal((await claimTelegramUpdate(db, 1003)).claimed, true);
  assert.equal(await ignoreTelegramUpdate(db, 1003), true);
  assert.equal(await isTelegramUpdateProcessed(db, 1003), true);

  const redelivery = await claimTelegramUpdate(db, 1003);
  assert.equal(redelivery.claimed, false);
  assert.equal(redelivery.duplicate, true);
  assert.equal(redelivery.status, "ignored");
});

test("an expired processing lease can be reclaimed after an interrupted invocation", async () => {
  const db = createReceiptDb();
  assert.equal((await claimTelegramUpdate(db, 1004)).claimed, true);
  db.rows.get(1004).leaseUntil = Date.now() - 1;

  const recovered = await claimTelegramUpdate(db, 1004);
  assert.equal(recovered.claimed, true);
  assert.equal(recovered.tracked, true);
});

test("untracked updates without a valid Telegram update_id can still be handled", async () => {
  const db = createReceiptDb();
  assert.deepEqual(await claimTelegramUpdate(db, undefined), { claimed: true, tracked: false });
});


test("delivered response marker prevents replay even when receipt completion must be recovered", async () => {
  const db = createReceiptDb();
  assert.equal((await claimTelegramUpdate(db, 1005)).claimed, true);
  assert.equal(await markTelegramUpdateResponseDelivered(db, 1005), true);
  assert.equal(await hasTelegramUpdateResponseDelivered(db, 1005), true);
  assert.equal(await releaseTelegramUpdateClaim(db, 1005), true);
  assert.equal(await isTelegramUpdateProcessed(db, 1005), true);
  const redelivery = await claimTelegramUpdate(db, 1005);
  assert.equal(redelivery.claimed, false);
  assert.equal(redelivery.duplicate, true);
  assert.equal(redelivery.status, "completed");
});

test("a delivered response keeps its receipt terminal if completion must be retried", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000002;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal(await markTelegramUpdateResponseDelivered(db, updateId), true);
    assert.equal(await hasTelegramUpdateResponseDelivered(db, updateId), true);
    assert.equal(await releaseTelegramUpdateClaim(db, updateId), true);
    assert.equal(await isTelegramUpdateProcessed(db, updateId), true);
    assert.equal((await claimTelegramUpdate(db, updateId)).duplicate, true);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.close();
  }
});

test("Telegram update receipt retention removes rows older than seven days", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const updateId = 900000000000001;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    const concurrentClaims = await Promise.all([
      claimTelegramUpdate(db, updateId),
      claimTelegramUpdate(db, updateId),
    ]);
    assert.equal(concurrentClaims.filter(result => result.claimed).length, 1);
    assert.equal(concurrentClaims.filter(result => result.inProgress).length, 1);
    assert.equal(await ignoreTelegramUpdate(db, updateId), true);
    await db.prepare(
      "UPDATE mib_telegram_update_receipts SET updated_at = NOW() - INTERVAL '8 days' WHERE update_id = ?"
    ).bind(updateId).run();
    assert.equal(await pruneIgnoredTelegramUpdates(db), 1);
    assert.equal(await isTelegramUpdateProcessed(db, updateId), false);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.close();
  }
});
