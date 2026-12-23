import test from "node:test";
import assert from "node:assert/strict";
import { GEMINI_REQUEST_GATE, withGeminiRequestSlot } from "../src/gemini-request-gate.js";

function createFakeDatabase(sharedLocks = new Set(), sharedQueue = new Map()) {
  let releasedWithLocks = false;
  const pool = {
    async connect() {
      const ownedLocks = new Set();
      let transactionOpen = false;
      return {
        async query(sql, params = []) {
          if (sql === "BEGIN") {
            transactionOpen = true;
            return { rows: [] };
          }
          if (sql.includes("pg_try_advisory_xact_lock")) {
            const key = String(params[0]);
            const acquired = !sharedLocks.has(key);
            if (acquired) {
              sharedLocks.add(key);
              ownedLocks.add(key);
            }
            return { rows: [{ acquired }] };
          }
          if (sql.includes(GEMINI_REQUEST_GATE.queueTable) && sql.includes("WITH candidate")) {
            for (let slot = 1; slot <= GEMINI_REQUEST_GATE.maxQueuedRequests; slot++) {
              if (!sharedQueue.has(slot)) {
                sharedQueue.set(slot, String(params[0]));
                return { rows: [{ slot_id: slot }] };
              }
            }
            return { rows: [] };
          }
          if (sql.includes(GEMINI_REQUEST_GATE.queueTable) && sql.includes("SET reservation_token = NULL")) {
            const token = String(params[0]);
            for (const [slot, owner] of sharedQueue) {
              if (owner === token) sharedQueue.delete(slot);
            }
            return { rows: [] };
          }
          if (sql === "COMMIT") {
            transactionOpen = false;
            return { rows: [] };
          }
          if (sql === "ROLLBACK") {
            for (const key of ownedLocks) sharedLocks.delete(key);
            ownedLocks.clear();
            transactionOpen = false;
            return { rows: [] };
          }
          throw new Error("Unexpected query in Gemini gate test: " + sql);
        },
        release(destroy = false) {
          releasedWithLocks = ownedLocks.size > 0 || transactionOpen;
          if (destroy) {
            for (const key of ownedLocks) sharedLocks.delete(key);
            ownedLocks.clear();
            transactionOpen = false;
          }
        },
      };
    },
    async query(sql, params = []) {
      const client = await pool.connect();
      try { return await client.query(sql, params); }
      finally { client.release(); }
    },
  };
  return {
    get releasedWithLocks() { return releasedWithLocks; },
    pool,
  };
}

test("serializes Gemini operations across separate database pools", async () => {
  const sharedLocks = new Set();
  const sharedQueue = new Map();
  const firstDb = createFakeDatabase(sharedLocks, sharedQueue);
  const secondDb = createFakeDatabase(sharedLocks, sharedQueue);
  let active = 0;
  let maximumActive = 0;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });

  const timing = { waitTimeoutMs: 1000, pollIntervalMs: 2, cooldownMs: 0 };

  const first = withGeminiRequestSlot(firstDb, async () => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    signalStarted();
    await new Promise(resolve => setTimeout(resolve, 25));
    active--;
    return "first";
  }, timing);

  await started;
  const second = withGeminiRequestSlot(secondDb, async () => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return "second";
  }, timing);

  assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
  assert.equal(maximumActive, 1);
  assert.equal(sharedLocks.size, 0);
  assert.equal(sharedQueue.size, 0);
  assert.equal(firstDb.releasedWithLocks, false);
  assert.equal(secondDb.releasedWithLocks, false);
});

test("rejects new Gemini requests when all five waiting slots are occupied", async () => {
  const sharedLocks = new Set([GEMINI_REQUEST_GATE.lockKey]);
  const sharedQueue = new Map(Array.from({ length: 5 }, (_, index) => [index + 1, "existing-" + index]));
  const db = createFakeDatabase(sharedLocks, sharedQueue);

  await assert.rejects(
    () => withGeminiRequestSlot(db, async () => "unreachable", {
      waitTimeoutMs: 100,
      pollIntervalMs: 2,
      cooldownMs: 0,
    }),
    error => error.code === "GEMINI_QUEUE_FULL",
  );
  assert.equal(sharedLocks.size, 1);
  assert.equal(sharedQueue.size, 5);
  assert.equal(db.releasedWithLocks, false);
});

test("releases its queue reservation after the wait deadline", async () => {
  const sharedLocks = new Set([GEMINI_REQUEST_GATE.lockKey]);
  const sharedQueue = new Map();
  const db = createFakeDatabase(sharedLocks, sharedQueue);
  let clock = 0;

  await assert.rejects(
    () => withGeminiRequestSlot(db, async () => "unreachable", {
      waitTimeoutMs: 10,
      pollIntervalMs: 3,
      cooldownMs: 0,
      now: () => clock,
      sleep: async milliseconds => { clock += milliseconds; },
    }),
    error => error.code === "GEMINI_QUEUE_TIMEOUT",
  );

  assert.equal(clock, 10);
  assert.deepEqual([...sharedLocks], [GEMINI_REQUEST_GATE.lockKey]);
  assert.equal(sharedQueue.size, 0);
  assert.equal(db.releasedWithLocks, false);
});

test("applies the one-second cooldown while the transaction lock is held", async () => {
  const sharedLocks = new Set();
  const sharedQueue = new Map();
  const db = createFakeDatabase(sharedLocks, sharedQueue);
  const pauses = [];

  const result = await withGeminiRequestSlot(db, async () => {
    assert.equal(sharedLocks.has(GEMINI_REQUEST_GATE.lockKey), true);
    return "done";
  }, {
    cooldownMs: 1000,
    sleep: async milliseconds => { pauses.push(milliseconds); },
  });

  assert.equal(result, "done");
  assert.deepEqual(pauses, [1000]);
  assert.equal(sharedLocks.size, 0);
  assert.equal(sharedQueue.size, 0);
});
