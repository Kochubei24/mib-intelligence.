import test from "node:test";
import assert from "node:assert/strict";
import { createDatabaseAccessor } from "../src/vercel-runtime.js";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test("concurrent requests share one database initialization promise", async () => {
  const initializationStarted = deferred();
  const finishInitialization = deferred();
  const database = { async close() {} };
  const createdEnvironments = [];
  let initializeCalls = 0;

  const getDatabase = createDatabaseAccessor({
    createDatabaseImpl(env) {
      createdEnvironments.push(env);
      return database;
    },
    async initializeDatabaseImpl(db, env) {
      assert.equal(db, database);
      assert.equal(env.VERCEL_ENV, "preview");
      assert.equal(env.AGENT_LAB_ENABLED, "1");
      initializeCalls += 1;
      initializationStarted.resolve();
      await finishInitialization.promise;
    },
  });

  const first = getDatabase({
    DATABASE_URL: "postgres://preview.example/database",
    VERCEL_ENV: "preview",
    AGENT_LAB_ENABLED: "1",
  });
  const second = getDatabase({
    DATABASE_URL: "postgres://preview.example/database",
    VERCEL_ENV: "preview",
    AGENT_LAB_ENABLED: "1",
  });

  assert.equal(first, second, "all concurrent callers should await the same promise");
  assert.equal(createdEnvironments.length, 1);
  assert.equal(createdEnvironments[0].DB_POOL_MAX, "2");

  await initializationStarted.promise;
  assert.equal(initializeCalls, 1);
  finishInitialization.resolve();

  assert.equal(await first, database);
  assert.equal(await second, database);
  assert.equal(getDatabase({ DATABASE_URL: "postgres://preview.example/database" }), first);
  assert.equal(initializeCalls, 1);
});

test("failed initialization closes its pool before allowing a retry", async () => {
  const initializationStarted = deferred();
  const failInitialization = deferred();
  const closeStarted = deferred();
  const finishClose = deferred();
  const firstError = new Error("database initialization failed");
  const databases = [];
  let initializeCalls = 0;
  let closeCalls = 0;

  const getDatabase = createDatabaseAccessor({
    createDatabaseImpl() {
      const database = {
        async close() {
          closeCalls += 1;
          closeStarted.resolve();
          await finishClose.promise;
        },
      };
      databases.push(database);
      return database;
    },
    async initializeDatabaseImpl(database) {
      initializeCalls += 1;
      if (database === databases[0]) {
        initializationStarted.resolve();
        await failInitialization.promise;
        throw firstError;
      }
    },
  });

  const failedAttempt = getDatabase({ DATABASE_URL: "postgres://preview.example/database" });
  const concurrentCaller = getDatabase({ DATABASE_URL: "postgres://preview.example/database" });
  assert.equal(failedAttempt, concurrentCaller);

  await initializationStarted.promise;
  failInitialization.resolve();
  await closeStarted.promise;

  const retryDuringClose = getDatabase({ DATABASE_URL: "postgres://preview.example/database" });
  assert.equal(retryDuringClose, failedAttempt, "a replacement pool must not start before cleanup completes");
  assert.equal(databases.length, 1);
  assert.equal(initializeCalls, 1);

  finishClose.resolve();
  await assert.rejects(failedAttempt, error => error === firstError);
  await assert.rejects(concurrentCaller, error => error === firstError);

  const recovered = await getDatabase({ DATABASE_URL: "postgres://preview.example/database" });
  assert.equal(recovered, databases[1]);
  assert.equal(databases.length, 2);
  assert.equal(initializeCalls, 2);
  assert.equal(closeCalls, 1);
});

test("missing database configuration does not poison a later valid initialization", async () => {
  let createCalls = 0;
  const database = { async close() {} };
  const getDatabase = createDatabaseAccessor({
    createDatabaseImpl() {
      createCalls += 1;
      return database;
    },
    async initializeDatabaseImpl() {},
  });

  assert.throws(() => getDatabase({}), /DATABASE_URL is not configured/u);
  assert.equal(createCalls, 0);

  assert.equal(
    await getDatabase({ DATABASE_URL: "postgres://preview.example/database" }),
    database,
  );
  assert.equal(createCalls, 1);
});

test("synchronous initializer failures are cleaned up and do not hide the original error", async () => {
  const firstError = new Error("synchronous initializer failure");
  let initializeCalls = 0;
  let closeCalls = 0;
  const databases = [];
  const getDatabase = createDatabaseAccessor({
    createDatabaseImpl() {
      const database = {
        async close() {
          closeCalls += 1;
          throw new Error("pool close failed");
        },
      };
      databases.push(database);
      return database;
    },
    initializeDatabaseImpl() {
      initializeCalls += 1;
      if (initializeCalls === 1) throw firstError;
    },
  });

  await assert.rejects(
    getDatabase({ DATABASE_URL: "postgres://preview.example/database" }),
    error => error === firstError,
  );
  assert.equal(closeCalls, 1);

  assert.equal(
    await getDatabase({ DATABASE_URL: "postgres://preview.example/database" }),
    databases[1],
  );
  assert.equal(initializeCalls, 2);
});
