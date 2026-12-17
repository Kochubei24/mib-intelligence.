import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { importD1Data } from "../scripts/import-postgres-data.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const databaseUrl = process.env.DATABASE_URL;

test("converts a D1 SQL dump to structured JSON without losing message text", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mib-d1-export-"));
  const sqlPath = path.join(directory, "export.sql");
  const jsonPath = path.join(directory, "export.json");
  try {
    await writeFile(sqlPath, `
      PRAGMA foreign_keys = ON;
      CREATE TABLE chats (chat_id INTEGER PRIMARY KEY, chat_type TEXT NOT NULL, title TEXT, username TEXT, first_seen_at TEXT, updated_at TEXT);
      CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT, first_name TEXT, last_name TEXT, first_seen_at TEXT, updated_at TEXT);
      CREATE TABLE messages (message_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, user_id INTEGER, message_date TEXT NOT NULL, edited_at TEXT, text TEXT, content_type TEXT NOT NULL DEFAULT 'text', reply_to_message_id INTEGER, is_edited INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(chat_id, message_id));
      INSERT INTO chats VALUES (123, 'private', 'Test', NULL, '2026-01-01', '2026-01-01');
      INSERT INTO users VALUES (456, 'tester', 'Test', 'User', '2026-01-01', '2026-01-01');
      INSERT INTO messages VALUES (789, 123, 456, '2026-01-01', NULL, 'Привет, MIB 🖤', 'text', NULL, 0);
    `);
    const result = spawnSync("python3", [
      path.join(here, "../scripts/convert-d1-export.py"),
      sqlPath,
      "--output",
      jsonPath,
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const data = JSON.parse(await readFile(jsonPath, "utf8"));
    assert.equal(data.chats.length, 1);
    assert.equal(data.users.length, 1);
    assert.equal(data.messages[0].text, "Привет, MIB 🖤");
    assert.equal(data.authorized_users.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects a D1 export missing required application tables", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mib-d1-invalid-"));
  const sqlPath = path.join(directory, "incomplete.sql");
  try {
    await writeFile(sqlPath, "CREATE TABLE users (user_id INTEGER PRIMARY KEY);");
    const result = spawnSync("python3", [
      path.join(here, "../scripts/convert-d1-export.py"),
      sqlPath,
      "--output",
      path.join(directory, "out.json"),
    ], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing required tables: chats, messages/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("imports D1 records into PostgreSQL transactionally and idempotently", { skip: !databaseUrl }, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = 9876543210456;
  const userId = 9876543210457;
  const data = {
    chats: [{ chat_id: chatId, chat_type: "supergroup", title: "Migration test", username: null, first_seen_at: "2026-01-01", updated_at: "2026-01-02" }],
    users: [{ user_id: userId, username: "migration_test", first_name: "Test", last_name: "User", first_seen_at: "2026-01-01", updated_at: "2026-01-02" }],
    authorized_users: [{ user_id: userId, authorized_by: 123456789, authorized_at: "2026-01-01" }],
    authorized_chats: [{ chat_id: chatId, chat_type: "supergroup", title: "Migration test", authorized_by: 123456789, authorized_at: "2026-01-01" }],
    messages: [{ message_id: 11, chat_id: chatId, user_id: userId, message_date: "2026-01-02", edited_at: null, text: "Historical message", content_type: "text", reply_to_message_id: null, is_edited: 0 }],
    bot_messages: [{ chat_id: chatId, message_id: 12, message_date: "2026-01-02", text: "MIB historical reply", reply_to_message_id: 11 }],
  };
  try {
    await initializePostgresDatabase(db);
    const first = await importD1Data(db, data);
    assert.deepEqual(first, {
      chats: 1, users: 1, authorized_users: 1,
      authorized_chats: 1, messages: 1, bot_messages: 1,
    });
    const updated = structuredClone(data);
    updated.chats[0].title = "Updated migration test";
    await importD1Data(db, updated);
    const chat = await db.prepare("SELECT title FROM chats WHERE chat_id = ?").bind(chatId).first();
    const message = await db.prepare("SELECT text FROM messages WHERE chat_id = ? AND message_id = ?").bind(chatId, 11).first();
    assert.equal(chat.title, "Updated migration test");
    assert.equal(message.text, "Historical message");
  } finally {
    await db.prepare("DELETE FROM bot_messages WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM messages WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM authorized_users WHERE user_id = ?").bind(userId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});
