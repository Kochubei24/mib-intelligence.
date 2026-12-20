import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase, toPostgresSql } from "../src/postgres-db.js";

const databaseUrl = process.env.DATABASE_URL;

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
