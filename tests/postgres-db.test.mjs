import test from "node:test";
import assert from "node:assert/strict";
import { toPostgresSql } from "../src/postgres-db.js";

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
  assert.match(sql, /to_char\(clock_timestamp\(\) AT TIME ZONE 'UTC'/);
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
