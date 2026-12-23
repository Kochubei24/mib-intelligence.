import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const { Client } = pg;
import { createPostgresDatabase, initializePostgresDatabase, toPostgresSql } from "../src/postgres-db.js";
import { acquireAgentLabExecutionLease } from "../src/agent-lab.js";
import { createChatAgentTools } from "../src/agent-tools.js";

const databaseUrl = process.env.DATABASE_URL;

test("Vercel PostgreSQL pools attach to Fluid lifecycle management with a short idle timeout", async () => {
  const client = { async query() { return { rows: [] }; } };
  const attachedPools = [];
  const db = createPostgresDatabase(
    { DATABASE_URL: "postgres://test.invalid/database", VERCEL_ENV: "preview" },
    {
      PoolClass: createPoolClass(client),
      attachDatabasePoolImpl(pool) { attachedPools.push(pool); },
    },
  );

  assert.deepEqual(attachedPools, [db.pool]);
  assert.equal(db.pool.options.idleTimeoutMillis, 5000);
  assert.equal(db.pool.options.connectionTimeoutMillis, 10000);
  await db.close();
});

function createPoolClass(client) {
  return class TestPool {
    constructor(options) {
      this.options = options;
      this.handlers = new Map();
    }
    on(event, handler) {
      this.handlers.set(event, handler);
      return this;
    }
    async connect() {
      return client;
    }
    async query(...args) {
      return client.query(...args);
    }
    async end() {}
  };
}

test("PostgreSQL pool catches idle-client errors without crashing the process", async () => {
  const client = { async query() { return { rows: [] }; } };
  const db = createPostgresDatabase(
    { DATABASE_URL: "postgres://test.invalid/database" },
    { PoolClass: createPoolClass(client) },
  );
  const handler = db.pool.handlers.get("error");
  assert.equal(typeof handler, "function");

  const messages = [];
  const originalConsoleError = console.error;
  console.error = (...args) => messages.push(args);
  try {
    handler(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), client);
  } finally {
    console.error = originalConsoleError;
    await db.close();
  }
  assert.equal(messages.length, 1);
  assert.match(messages[0][0], /PostgreSQL idle client error \(ECONNRESET\)/u);
  assert.match(messages[0][0], /socket hang up/u);
});

test("transaction destroys a client when rollback fails and preserves the original error", async () => {
  const originalError = new Error("transaction work failed");
  const rollbackError = new Error("rollback failed");
  const calls = [];
  const releases = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql === "ROLLBACK") throw rollbackError;
      return { rows: [] };
    },
    release(...args) { releases.push(args); },
  };
  const db = createPostgresDatabase(
    { DATABASE_URL: "postgres://test.invalid/database" },
    { PoolClass: createPoolClass(client) },
  );

  await assert.rejects(
    db.transaction(async () => { throw originalError; }),
    error => error === originalError,
  );
  assert.deepEqual(calls, ["BEGIN", "ROLLBACK"]);
  assert.deepEqual(releases, [[true]]);
});

test("transaction returns its client normally after a successful rollback", async () => {
  const calls = [];
  const releases = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      return { rows: [] };
    },
    release(...args) { releases.push(args); },
  };
  const db = createPostgresDatabase(
    { DATABASE_URL: "postgres://test.invalid/database" },
    { PoolClass: createPoolClass(client) },
  );
  const originalError = new Error("expected callback failure");

  await assert.rejects(
    db.transaction(async () => { throw originalError; }),
    error => error === originalError,
  );
  assert.deepEqual(calls, ["BEGIN", "ROLLBACK"]);
  assert.deepEqual(releases, [[]]);
});

test("schema initialization destroys its client when rollback also fails", async () => {
  const commitError = new Error("commit failed");
  const rollbackError = new Error("rollback failed");
  const calls = [];
  const releases = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql === "COMMIT") throw commitError;
      if (sql === "ROLLBACK") throw rollbackError;
      if (sql.startsWith("SELECT version FROM schema_migrations")) {
        return { rowCount: 1, rows: [{ version: "already-applied" }] };
      }
      return { rowCount: 0, rows: [] };
    },
    release(...args) { releases.push(args); },
  };
  const db = createPostgresDatabase(
    { DATABASE_URL: "postgres://test.invalid/database" },
    { PoolClass: createPoolClass(client) },
  );
  const originalConsoleInfo = console.info;
  console.info = () => {};
  try {
    await assert.rejects(initializePostgresDatabase(db), error => error === commitError);
  } finally {
    console.info = originalConsoleInfo;
    await db.close();
  }
  assert.ok(calls.includes("ROLLBACK"));
  assert.deepEqual(releases, [[true]]);
});

test("PostgreSQL adapter initializes the MIB schema and preserves D1 query semantics", { skip: !databaseUrl }, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  try {
    await initializePostgresDatabase(db);

    const insert = await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title",
    ).bind(9876543210123, "private", "Adapter test").run();
    assert.equal(insert.meta.changes, 1);

    const row = await db.prepare("SELECT chat_id, chat_type, title FROM chats WHERE chat_id = ?")
      .bind(9876543210123).first();
    assert.equal(row.chat_id, "9876543210123");
    assert.equal(row.chat_type, "private");
    assert.equal(row.title, "Adapter test");

    const ignored = await db.prepare("INSERT OR IGNORE INTO langsearch_control (id) VALUES (1)").run();
    assert.equal(ignored.meta.changes, 1);
    const ignoredAgain = await db.prepare("INSERT OR IGNORE INTO langsearch_control (id) VALUES (1)").run();
    assert.equal(ignoredAgain.meta.changes, 0);

    const rows = await db.prepare("SELECT chat_id FROM chats WHERE chat_id = ?").bind(9876543210123).all();
    assert.equal(rows.results.length, 1);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(9876543210123).run();
    await db.prepare("DELETE FROM langsearch_control WHERE id = 1").run();
    await db.close();
  }
});

test("hybrid chat search finds Russian and English inflections without literal substring matches", {
  skip: !databaseUrl,
}, async () => {
  const chatId = "-9876543210987";
  const userId = "9876543210987";
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  try {
    await initializePostgresDatabase(db, {
      VERCEL_ENV: "preview",
      VERCEL_GIT_COMMIT_REF: "feat/agent-core-preview-lab",
      AGENT_LAB_ENABLED: "1",
    });
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title",
    ).bind(chatId, "supergroup", "Hybrid search integration test").run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET username = excluded.username",
    ).bind(userId, "hybrid_search_test", "Hybrid Search Test").run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, ?, ?, 'user', NOW(), ?, 'text'), (?, ?, ?, 'user', NOW(), ?, 'text'), " +
      "(?, ?, ?, 'user', NOW(), ?, 'text') " +
      "ON CONFLICT(chat_id, message_id) DO UPDATE SET text = excluded.text, message_date = excluded.message_date",
    ).bind(
      chatId, 910001, userId, "Участники довольны поручениями игрового помощника.",
      chatId, 910002, userId, "The team studies outcomes after each release.",
      chatId, 910003, userId, "The team reviewed implementation tasks.",
    ).run();

    const toolset = createChatAgentTools({
      db,
      chatId,
      currentMessageId: 999999,
    });
    const result = await toolset.execute("search_chat_messages", {
      queries: ["поручение", "study", "implementaion"],
    });
    const russian = result.query_results.find(item => item.query === "поручение");
    const english = result.query_results.find(item => item.query === "study");
    const fuzzy = result.query_results.find(item => item.query === "implementaion");
    assert.equal(russian.matched_count, 1);
    assert.equal(english.matched_count, 1);
    assert.equal(fuzzy.matched_count, 1);
    assert.ok(russian.returned_message_ids.includes("910001"));
    assert.ok(english.returned_message_ids.includes("910002"));
    assert.ok(fuzzy.returned_message_ids.includes("910003"));

    const russianMessage = result.messages.find(item => item.message_id === "910001");
    const englishMessage = result.messages.find(item => item.message_id === "910002");
    const fuzzyMessage = result.messages.find(item => item.message_id === "910003");
    assert.ok(russianMessage.match_types.includes("full_text"));
    assert.ok(englishMessage.match_types.includes("full_text"));
    assert.ok(fuzzyMessage.match_types.includes("fuzzy"));
    assert.ok(!russianMessage.text.toLocaleLowerCase("ru").includes("поручение"));
    assert.ok(!englishMessage.text.toLocaleLowerCase("en").includes("study"));
    assert.ok(!fuzzyMessage.text.toLocaleLowerCase("en").includes("implementaion"));
  } finally {
    await db.prepare("DELETE FROM messages WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

test("PostgreSQL pool times out queued queries and removes the waiter", {
  skip: !databaseUrl,
}, async () => {
  class ShortQueueTimeoutPool extends pg.Pool {
    constructor(options) {
      super({ ...options, connectionTimeoutMillis: 50 });
    }
  }

  const db = createPostgresDatabase(
    { DATABASE_URL: databaseUrl, DB_POOL_MAX: "1" },
    { PoolClass: ShortQueueTimeoutPool },
  );
  let heldClient = null;

  try {
    heldClient = await db.pool.connect();
    const queuedQuery = db.prepare("SELECT 42::integer AS value").first();
    const queueDeadline = Date.now() + 1_000;
    while (db.pool.waitingCount !== 1 && Date.now() < queueDeadline) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }

    assert.equal(db.pool.waitingCount, 1, "the query should wait behind the checked-out client");
    await assert.rejects(
      queuedQuery,
      error => /timeout exceeded when trying to connect/u.test(error.message),
    );
    assert.equal(db.pool.waitingCount, 0, "a timed-out query must be removed from the queue");

    heldClient.release();
    heldClient = null;
    const recovered = await db.prepare("SELECT 42::integer AS value").first();
    assert.equal(recovered.value, 42, "the pool must remain usable after a waiter times out");
  } finally {
    if (heldClient) heldClient.release();
    await db.close();
  }
});

test("translates D1 positional placeholders to PostgreSQL parameters", () => {
  assert.equal(
    toPostgresSql("SELECT * FROM messages WHERE chat_id = ? AND message_id <> ?"),
    "SELECT * FROM messages WHERE chat_id = $1 AND message_id <> $2",
  );
});

test("translates SQLite INSERT OR IGNORE to PostgreSQL conflict handling", () => {
  assert.equal(
    toPostgresSql("INSERT OR IGNORE INTO langsearch_control (id) VALUES (1)"),
    "INSERT INTO langsearch_control (id) VALUES (1) ON CONFLICT DO NOTHING",
  );
});

test("translates SQLite UTC timestamp defaults to PostgreSQL expressions", () => {
  const sql = toPostgresSql("CREATE TABLE example (created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))");
  assert.ok(sql.includes("to_char(clock_timestamp() AT TIME ZONE 'UTC'"));
  assert.doesNotMatch(sql, /strftime/);
});

test("widens SQLite integer primary keys to PostgreSQL BIGINT", () => {
  assert.equal(
    toPostgresSql("CREATE TABLE example (chat_id INTEGER PRIMARY KEY)"),
    "CREATE TABLE example (chat_id BIGINT PRIMARY KEY)",
  );
});

test("preserves existing PostgreSQL-compatible UPSERT statements", () => {
  const sql = "INSERT INTO users (user_id) VALUES (?) ON CONFLICT(user_id) DO UPDATE SET user_id = excluded.user_id";
  assert.equal(
    toPostgresSql(sql),
    "INSERT INTO users (user_id) VALUES ($1) ON CONFLICT(user_id) DO UPDATE SET user_id = excluded.user_id",
  );
});


test("PostgreSQL statements are bounded by a configurable server-side timeout", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({
    DATABASE_URL: databaseUrl,
    DB_POOL_MAX: "1",
    DB_STATEMENT_TIMEOUT_MS: "100",
  });
  try {
    await assert.rejects(
      db.prepare("SELECT pg_sleep(0.5)").first(),
      error => error?.code === "57014" && /statement timeout/i.test(error.message),
    );
  } finally {
    await db.close();
  }
});

test("PostgreSQL releases a session advisory lock when its owning connection ends", {
  skip: !databaseUrl,
}, async () => {
  const owner = new Client({ connectionString: databaseUrl });
  const contender = new Client({ connectionString: databaseUrl });
  const lockKey = "734921806253";
  let ownerConnected = false;
  let contenderConnected = false;

  try {
    await owner.connect();
    ownerConnected = true;
    await contender.connect();
    contenderConnected = true;

    const acquired = await owner.query(
      "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
      [lockKey],
    );
    assert.equal(acquired.rows[0].acquired, true);

    const blocked = await contender.query(
      "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
      [lockKey],
    );
    assert.equal(blocked.rows[0].acquired, false);

    await owner.end();
    ownerConnected = false;

    const recovered = await contender.query(
      "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
      [lockKey],
    );
    assert.equal(recovered.rows[0].acquired, true);
    const unlocked = await contender.query(
      "SELECT pg_advisory_unlock($1::bigint) AS released",
      [lockKey],
    );
    assert.equal(unlocked.rows[0].released, true);
  } finally {
    if (ownerConnected) await owner.end().catch(() => {});
    if (contenderConnected) await contender.end().catch(() => {});
  }
});

test("PostgreSQL pool replaces an idle connection terminated by the server", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "1" });
  const originalConsoleError = console.error;
  const errorLogs = [];
  let idleClient = null;
  let killer = null;
  console.error = (...args) => errorLogs.push(args.join(" "));

  try {
    idleClient = await db.pool.connect();
    const pidResult = await idleClient.query("SELECT pg_backend_pid() AS pid");
    const backendPid = pidResult.rows[0].pid;
    idleClient.release();
    idleClient = null;

    killer = new Client({ connectionString: databaseUrl });
    await killer.connect();
    const termination = await killer.query(
      "SELECT pg_terminate_backend($1) AS terminated",
      [backendPid],
    );
    assert.equal(termination.rows[0].terminated, true);
    await killer.end();
    killer = null;

    const errorDeadline = Date.now() + 2_000;
    while (!errorLogs.length && Date.now() < errorDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(
      errorLogs.some(message => message.includes("PostgreSQL idle client error")),
      "the pool should report and remove the failed idle connection",
    );

    const recovered = await db.pool.query("SELECT 1 AS recovered");
    assert.equal(recovered.rows[0].recovered, 1);
  } finally {
    if (idleClient) idleClient.release(true);
    if (killer) await killer.end().catch(() => {});
    await db.close();
    console.error = originalConsoleError;
  }
});


test("PostgreSQL Agent Lab leases serialize pooled-style requests and fence stale releases", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const lockKey = "global";

  try {
    await initializePostgresDatabase(db, {
      VERCEL_ENV: "preview",
      VERCEL_GIT_COMMIT_REF: "feat/agent-core-preview-lab",
      AGENT_LAB_ENABLED: "1",
    });
    await db.pool.query("DELETE FROM agent_lab_execution_leases WHERE lock_key = $1", [lockKey]);

    const contenders = await Promise.all([
      acquireAgentLabExecutionLease(db),
      acquireAgentLabExecutionLease(db),
    ]);
    const owners = contenders.filter(value => typeof value === "function");
    assert.equal(owners.length, 1, "exactly one concurrent request should acquire the lease");
    assert.equal(contenders.filter(value => value === null).length, 1);
    await owners[0]();

    const staleRelease = await acquireAgentLabExecutionLease(db);
    assert.equal(typeof staleRelease, "function");
    await db.pool.query(
      "UPDATE agent_lab_execution_leases SET expires_at = NOW() - INTERVAL '1 millisecond' WHERE lock_key = $1",
      [lockKey],
    );

    const successorRelease = await acquireAgentLabExecutionLease(db);
    assert.equal(typeof successorRelease, "function", "an expired lease should be atomically taken over");

    await assert.rejects(
      staleRelease(),
      /lease was no longer owned/u,
      "a stale owner must not delete the successor's lease",
    );
    assert.equal(await acquireAgentLabExecutionLease(db), null);
    await successorRelease();
    assert.equal(typeof await acquireAgentLabExecutionLease(db), "function");
  } finally {
    await db.pool.query("DELETE FROM agent_lab_execution_leases WHERE lock_key = $1", [lockKey]).catch(() => {});
    await db.close();
  }
});


test("shared Gemini dispatcher coordinates concurrent requests through PostgreSQL transactions", {
  skip: !databaseUrl,
}, async () => {
  const { createPostgresGeminiRequestDispatcher } = await import("../src/gemini-dispatcher.js");
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const leases = [];
  const pending = [];
  let requestIds = [];
  let testStage = null;
  const thirdController = new AbortController();
  try {
    await initializePostgresDatabase(db, {
      VERCEL_ENV: "preview",
      VERCEL_GIT_COMMIT_REF: "feat/agent-core-preview-lab",
      AGENT_LAB_ENABLED: "1",
    });
    const config = {
      maxConcurrentRequests: 2,
      minStartIntervalMs: 1,
      maxRequestsPerMinute: 12,
      maxRequestsPerDay: 350,
      maxInputTokensPerMinute: 175_000,
    };
    const firstDispatcher = createPostgresGeminiRequestDispatcher(db, { config, pollIntervalMs: 5 });
    const secondDispatcher = createPostgresGeminiRequestDispatcher(db, { config, pollIntervalMs: 5 });
    const thirdDispatcher = createPostgresGeminiRequestDispatcher(db, { config, pollIntervalMs: 5 });
    const deadlineAt = Date.now() + 15_000;
    testStage = "gemini-dispatcher-pg-test-" + Date.now();
    const input = text => ({ messages: [{ role: "user", content: text }] });

    const first = await firstDispatcher.acquire({ input: input("first request"), stage: testStage + "-first", timeoutMs: 2_000, deadlineAt });
    leases.push([firstDispatcher, first]);
    const second = await secondDispatcher.acquire({ input: input("second request"), stage: testStage + "-second", timeoutMs: 2_000, deadlineAt });
    leases.push([secondDispatcher, second]);
    requestIds = [first.id, second.id];

    const thirdPromise = thirdDispatcher.acquire({
      input: input("third request"),
      stage: testStage + "-third",
      signal: thirdController.signal,
      timeoutMs: 2_000,
      deadlineAt,
    });
    pending.push(thirdPromise);
    await new Promise(resolve => setTimeout(resolve, 25));

    const queued = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM agent_lab_gemini_dispatch_requests " +
      "WHERE status = 'queued' AND stage LIKE ?"
    ).bind(testStage + "%").first();
    assert.equal(queued.count, 1, "the third request must wait in the shared PostgreSQL queue");

    await firstDispatcher.release(first, {
      outcome: "completed",
      providerStatus: 200,
      inputTokens: 17,
      latencyMs: 45,
    });
    leases.shift();
    const third = await thirdPromise;
    leases.push([thirdDispatcher, third]);
    requestIds.push(third.id);

    assert.equal(second.activeAtStart, 2);
    assert.equal(third.activeAtStart, 2);
    const activeRows = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM agent_lab_gemini_dispatch_requests " +
      "WHERE status = 'active' AND lease_expires_at > clock_timestamp()"
    ).first();
    assert.equal(activeRows.count, 2);

    await secondDispatcher.release(second, {
      outcome: "failed",
      providerStatus: 503,
      latencyMs: 71,
    });
    leases.shift();
    await thirdDispatcher.release(third, {
      outcome: "completed",
      providerStatus: 200,
      inputTokens: 19,
      latencyMs: 52,
    });
    leases.shift();

    const recorded = await db.prepare(
      "SELECT status, provider_status, actual_input_tokens FROM agent_lab_gemini_dispatch_requests " +
      "WHERE request_id = ?"
    ).bind(third.id).first();
    assert.equal(recorded.status, "completed");
    assert.equal(recorded.provider_status, 200);
    assert.equal(Number(recorded.actual_input_tokens), 19);
  } finally {
    for (const [dispatcher, lease] of leases) {
      await dispatcher.release(lease, { outcome: "failed" }).catch(() => {});
    }
    thirdController.abort();
    await Promise.allSettled(pending);
    if (typeof testStage === "string") {
      await db.prepare(
        "DELETE FROM agent_lab_gemini_dispatch_requests WHERE stage LIKE ?"
      ).bind(testStage + "%").run().catch(() => {});
    }
    await db.close();
  }
});
