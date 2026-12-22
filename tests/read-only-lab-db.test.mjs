import test from "node:test";
import assert from "node:assert/strict";
import {
  createReadOnlyAdapter,
  createReadOnlyLabDatabaseAccessor,
} from "../src/read-only-lab-db.js";

function mockPool({ rows = [{ value: 7 }], failOn = null } = {}) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql: String(sql), params });
      if (failOn && String(sql).includes(failOn)) throw new Error("mock query failure");
      if (String(sql).includes("current_setting")) return { rows: [{ read_only: "on" }], rowCount: 1 };
      return { rows, rowCount: rows.length };
    },
    release() { calls.push({ sql: "RELEASE" }); },
  };
  return {
    calls,
    pool: {
      async connect() { return client; },
      async end() { calls.push({ sql: "POOL_END" }); },
    },
  };
}

test("wraps every SQL read in an explicit BEGIN READ ONLY transaction", async () => {
  const mock = mockPool({ rows: [{ value: 7 }] });
  const db = createReadOnlyAdapter(mock.pool);

  const row = await db.prepare("SELECT ?::integer AS value").bind(7).first();
  assert.deepEqual(row, { value: 7 });
  assert.equal(mock.calls[0].sql, "BEGIN READ ONLY");
  assert.equal(mock.calls[1].sql, "SELECT $1::integer AS value");
  assert.deepEqual(mock.calls[1].params, [7]);
  assert.equal(mock.calls[2].sql, "COMMIT");
  assert.equal(mock.calls[3].sql, "RELEASE");
});

test("returns read rows from .all() and blocks .run() and arbitrary transactions", async () => {
  const mock = mockPool({ rows: [{ id: 1 }, { id: 2 }] });
  const db = createReadOnlyAdapter(mock.pool);
  const result = await db.prepare("SELECT 1 AS id").all();

  assert.deepEqual(result.results, [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(result.meta, { changes: 0 });
  await assert.rejects(() => db.prepare("UPDATE messages SET text = 'x'").run(), /writes are disabled/);
  await assert.rejects(() => db.transaction(async () => {}), /transactions that can write are disabled/);
  assert.equal(mock.calls.length, 4);
});

test("rolls back failed reads and releases the connection", async () => {
  const mock = mockPool({ failOn: "SELECT broken" });
  const db = createReadOnlyAdapter(mock.pool);
  await assert.rejects(() => db.prepare("SELECT broken").first(), /mock query failure/);
  assert.deepEqual(mock.calls.map(call => call.sql), [
    "BEGIN READ ONLY",
    "SELECT broken",
    "ROLLBACK",
    "RELEASE",
  ]);
});

test("rejects non-Preview, wrong-branch and non-read-only environments before connecting", async () => {
  let databaseCreations = 0;
  const db = { prepare() { return { async first() { return "on"; } }; } };
  const getDb = createReadOnlyLabDatabaseAccessor({
    createDatabase() { databaseCreations++; return db; },
  });
  const base = {
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_REF: "feat/gemini-high-lab",
    AGENT_LAB_ENABLED: "1",
    DB_READ_ONLY: "1",
  };
  await assert.rejects(() => getDb({ ...base, VERCEL_ENV: "production", DATABASE_URL: "postgres://test" }), /only in the protected/);
  await assert.rejects(() => getDb({ ...base, VERCEL_GIT_COMMIT_REF: "main", DATABASE_URL: "postgres://test" }), /only in the protected/);
  await assert.rejects(() => getDb({ ...base, DB_READ_ONLY: "0", DATABASE_URL: "postgres://test" }), /only in the protected/);
  assert.equal(databaseCreations, 0);
  assert.equal(await getDb({ ...base, DATABASE_URL: "postgres://test" }), db);
  assert.equal(databaseCreations, 1);
});

test("refuses a lab database that does not report transaction_read_only=on", async () => {
  const getDb = createReadOnlyLabDatabaseAccessor({
    createDatabase() {
      return { prepare() { return { async first() { return "off"; } }; }, async close() {} };
    },
  });
  await assert.rejects(() => getDb({
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_REF: "feat/gemini-high-lab",
    AGENT_LAB_ENABLED: "1",
    DB_READ_ONLY: "1",
    DATABASE_URL: "postgres://test",
  }), /did not enter read-only mode/);
});
