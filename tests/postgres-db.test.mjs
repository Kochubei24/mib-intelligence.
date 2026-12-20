import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase, normalizePostgresConnectionString, toPostgresSql } from "../src/postgres-db.js";

const databaseUrl = process.env.DATABASE_URL;

test("normalizes legacy node-postgres SSL aliases to explicit full verification", () => {
  for (const sslmode of ["prefer", "require", "verify-ca", "REQUIRE"]) {
    const source = `postgresql://mib%40bot:p%3Ass%40word@ep.example.neon.tech:5432/mib?sslmode=${sslmode}&channel_binding=require`;
    const normalized = new URL(normalizePostgresConnectionString(source));

    assert.equal(normalized.searchParams.get("sslmode"), "verify-full");
    assert.equal(normalized.searchParams.get("channel_binding"), "require");
    assert.equal(normalized.username, "mib%40bot");
    assert.equal(normalized.password, "p%3Ass%40word");
    assert.equal(normalized.hostname, "ep.example.neon.tech");
    assert.equal(normalized.pathname, "/mib");
  }
});

test("leaves explicit verify-full, disabled TLS, and URLs without sslmode unchanged", () => {
  for (const source of [
    "postgresql://user:password@localhost:5432/mib?sslmode=verify-full",
    "postgresql://user:password@localhost:5432/mib?sslmode=disable",
    "postgresql://user:password@localhost:5432/mib?application_name=mib",
  ]) {
    assert.equal(normalizePostgresConnectionString(source), source);
  }
});

test("respects an explicit opt-in to libpq SSL compatibility", () => {
  const source = "postgresql://user:password@localhost:5432/mib?sslmode=require&uselibpqcompat=true";
  assert.equal(normalizePostgresConnectionString(source), source);
});

test("does not rewrite non-PostgreSQL or invalid connection strings", () => {
  for (const source of [
    "https://example.com/?sslmode=require",
    "not a connection string",
  ]) {
    assert.equal(normalizePostgresConnectionString(source), source);
  }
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
