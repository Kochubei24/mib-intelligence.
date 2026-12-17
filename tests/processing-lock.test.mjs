import test from "node:test";
import assert from "node:assert/strict";
import { acquireProcessingLock, releaseProcessingLock } from "../src/index.js";

function createDb() {
  let lock = null;
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (sql.includes("INSERT INTO mib_processing_lock")) {
                const [token, leaseUntil, now] = args;
                if (!lock || lock.leaseUntil <= now) {
                  lock = { token, leaseUntil };
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              if (sql.includes("DELETE FROM mib_processing_lock")) {
                const [token] = args;
                if (lock?.token === token) {
                  lock = null;
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              return { meta: { changes: 0 } };
            },
          };
        },
      };
    },
    getLock: () => lock,
  };
}

test("only one addressed message can hold the global MIB processing lock", async () => {
  const db = createDb();
  const first = await acquireProcessingLock(db, "first", 1_000);
  const second = await acquireProcessingLock(db, "second", 1_001);

  assert.equal(first, "first");
  assert.equal(second, null);
  assert.equal(db.getLock().token, "first");
});

test("the processing lock is released after a request completes", async () => {
  const db = createDb();
  const first = await acquireProcessingLock(db, "first", 1_000);
  await releaseProcessingLock(db, first);

  const second = await acquireProcessingLock(db, "second", 1_001);
  assert.equal(second, "second");
  assert.equal(db.getLock().token, "second");
});

test("an expired lock can be recovered after an interrupted Worker request", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "stale", 1_000);
  const recovered = await acquireProcessingLock(db, "recovered", 601_001);

  assert.equal(recovered, "recovered");
  assert.equal(db.getLock().token, "recovered");
});

test("a stale request cannot release a newer request's lock", async () => {
  const db = createDb();
  await acquireProcessingLock(db, "old", 1_000);
  await acquireProcessingLock(db, "new", 601_001);
  await releaseProcessingLock(db, "old");

  assert.equal(db.getLock().token, "new");
});
