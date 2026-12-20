import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sendTelegramMessage, splitTelegramHtmlMessage, splitTelegramMessage } from "../src/telegram.js";
import { buildAnswer, buildConversationSystemPrompt } from "../src/index.js";



test("ordinary conversation is instructed not to claim live web-search access", () => {
  const prompt = buildConversationSystemPrompt(false);
  assert.match(prompt, /Публичный поиск в интернете в MIB v1 отключён/);
  assert.match(prompt, /Не выдавай знания модели за свежую проверку/);
});

test("forced public search fails closed instead of returning model-only information", async () => {
  const result = await buildAnswer(
    { LANGSEARCH_API_KEY: "must-not-be-used", GEMINI_API_KEY: "test-key" },
    -100123,
    456,
    "latest news",
    {},
    { forceWebSearch: true, allowWebSearch: true },
  );
  assert.equal(
    result,
    "Публичный поиск сейчас отключён. Не буду выдавать ответ из памяти модели как результат свежего поиска. 🖤",
  );
});

test("history report Workflow retries respect Telegram retry_after", async () => {
  const source = await readFile(
    new URL("../workflows/history-analysis-steps.js", import.meta.url),
    "utf8",
  );
  assert.match(source, /import \{ FatalError, RetryableError \} from "workflow"/);
  assert.match(source, /const retryAfterMs = \(retryAfter \+ 1\) \* 1000/);
  assert.match(source, /retryAfter: retryAfterMs/);
  assert.match(source, /extendHistoryJobProcessingLockForRetry\(db, jobId, executionToken, executionGeneration, retryAfterMs\)/);
});

test("Telegram message splitting respects the platform size limit", () => {
  const original = ("Содержательное сообщение с Unicode 🙂 и длинным текстом. ").repeat(180);
  const parts = splitTelegramMessage(original);
  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => Array.from(part).length <= 3800));
  assert.equal(parts.join(""), original);
});

test("Telegram message splitting preserves paragraph boundaries and Unicode", () => {
  const original = "Первая строка.\n\n" + "🙂".repeat(5000) + "\nПоследняя строка.";
  const parts = splitTelegramMessage(original);
  assert.ok(parts.every(part => Array.from(part).length <= 3800));
  assert.equal(parts.join(""), original);
});


test("Telegram API ok=false is treated as a failed delivery", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ ok: false, description: "Bad Request: chat not found" }),
  });
  try {
    await assert.rejects(
      sendTelegramMessage({ TELEGRAM_BOT_TOKEN: "test-token" }, 123, "Report"),
      /Telegram sendMessage was not accepted: Bad Request: chat not found/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("Telegram API errors preserve retry_after and migration parameters", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 429,
    text: async () => JSON.stringify({
      ok: false,
      error_code: 429,
      description: "Too Many Requests",
      parameters: { retry_after: 37 },
    }),
  });
  try {
    await assert.rejects(
      sendTelegramMessage({ TELEGRAM_BOT_TOKEN: "test-token" }, 123, "Report"),
      error => {
        assert.equal(error.name, "TelegramApiError");
        assert.equal(error.httpStatus, 429);
        assert.equal(error.errorCode, 429);
        assert.equal(error.retryAfterSeconds, 37);
        assert.equal(error.migrateToChatId, null);
        return true;
      },
    );
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ok: false,
        error_code: 400,
        description: "Group migrated",
        parameters: { migrate_to_chat_id: -1001234567890 },
      }),
    });
    await assert.rejects(
      sendTelegramMessage({ TELEGRAM_BOT_TOKEN: "test-token" }, 123, "Report"),
      error => {
        assert.equal(error.errorCode, 400);
        assert.equal(error.retryAfterSeconds, null);
        assert.equal(error.migrateToChatId, -1001234567890);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("non-history command replies checkpoint delivery per Telegram fragment without storing text", async () => {
  const originalFetch = globalThis.fetch;
  const statements = [];
  let telegramCalls = 0;
  const DB = {
    async transaction(callback) { return callback(DB); },
    prepare(sql) {
      let params = [];
      const statement = {
        bind(...values) { params = values; return statement; },
        async run() {
          statements.push({ sql, params });
          return { meta: { changes: 1 } };
        },
      };
      return statement;
    },
  };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      ok: true,
      result: {
        message_id: ++telegramCalls,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: "private" },
        text: "Delivered fragment",
      },
    }),
  });
  try {
    const text = "Command report ".repeat(400);
    const delivered = await sendTelegramMessage(
      { TELEGRAM_BOT_TOKEN: "test-token", DB },
      123,
      text,
      456,
      { persistHistory: false, updateId: 789 },
    );
    assert.equal(delivered.message_id, 1);
    assert.ok(telegramCalls > 1);
    assert.equal(statements.length, telegramCalls);
    assert.ok(statements.every(item => item.sql.includes("SET response_delivered = TRUE")));
    assert.ok(statements.every(item => item.params[0] === 789));
    assert.ok(statements.every(item => !item.sql.includes("INSERT INTO messages")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("durable Telegram sender persists the full response before sending and checkpoints each fragment", async () => {
  const originalFetch = globalThis.fetch;
  const statements = [];
  let telegramCalls = 0;
  const task = {
    update_id: 790,
    chat_id: 123,
    reply_to_message_id: 456,
    persist_history: false,
    status: "processing",
    lease_token: "task-owner",
    response_parts: null,
    next_part_index: 0,
    telegram_message_ids: [],
  };
  const DB = {
    async transaction(callback) { return callback(DB); },
    prepare(sql) {
      let params = [];
      const statement = {
        bind(...values) { params = values; return statement; },
        async first() {
          statements.push({ sql, params });
          if (sql.startsWith("SELECT * FROM mib_telegram_update_tasks")) return structuredClone(task);
          if (sql.includes("SELECT update_id FROM mib_telegram_update_tasks")) {
            return task.status === "delivering" && task.lease_token === params[1]
              ? { update_id: task.update_id }
              : null;
          }
          if (sql.includes("SET status = 'prepared'")) {
            task.status = "prepared";
            task.response_parts = JSON.parse(params[0]);
            task.delivery_deadline_at = new Date(Date.now() + 30_000).toISOString();
            task.next_part_index = 0;
            return { update_id: task.update_id };
          }
          if (sql.includes("SET status = 'delivering'")) {
            task.status = "delivering";
            return structuredClone(task);
          }
          if (sql.includes("SET next_part_index = next_part_index + 1")) {
            const expected = params[4];
            if (task.next_part_index !== expected) return null;
            task.next_part_index++;
            task.telegram_message_ids.push(Number(params[0]));
            return { next_part_index: task.next_part_index };
          }
          if (sql.includes("SET status = 'completed'")) {
            task.status = "completed";
            task.response_parts = null;
            return { update_id: task.update_id };
          }
          return null;
        },
        async run() {
          statements.push({ sql, params });
          if (sql.includes("SET response_delivered = TRUE")) return { meta: { changes: 1 } };
          return { meta: { changes: 1 } };
        },
      };
      return statement;
    },
  };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      ok: true,
      result: {
        message_id: ++telegramCalls,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: "private" },
        text: "Delivered fragment",
      },
    }),
  });
  try {
    const response = "Durable response ".repeat(700);
    await sendTelegramMessage(
      { TELEGRAM_BOT_TOKEN: "test-token", DB },
      123,
      response,
      456,
      { persistHistory: false, updateId: 790, taskToken: "task-owner" },
    );
    assert.ok(telegramCalls > 1);
    assert.equal(task.status, "completed");
    assert.equal(task.response_parts, null);
    assert.equal(task.next_part_index, telegramCalls);
    assert.equal(task.telegram_message_ids.length, telegramCalls);
    assert.equal(statements.filter(item => item.sql.includes("SET status = 'prepared'")).length, 1);
    assert.equal(statements.filter(item => item.sql.includes("SET next_part_index = next_part_index + 1")).length, telegramCalls);
    assert.ok(statements.every(item => !item.sql.includes("INSERT INTO messages")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Telegram HTML splitting keeps tags balanced across message boundaries", () => {
  const original = "<b>Заголовок</b> " + "<a href=\"https://example.com\">" + "🙂&amp;текст ".repeat(900) + "</a> <i>конец</i>";
  const parts = splitTelegramHtmlMessage(original);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(Array.from(part.replace(/<[^>]*>/g, "").replace(/&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]+);/gi, "x")).length <= 3800);
    const stack = [];
    for (const token of part.match(/<\/?[a-zA-Z0-9-]+(?:\s+[^>]*)?>/g) || []) {
      const name = token.match(/^<\/?([a-zA-Z0-9-]+)/)[1].toLowerCase();
      if (token.startsWith("</")) assert.equal(stack.pop(), name);
      else if (!token.endsWith("/>")) stack.push(name);
    }
    assert.equal(stack.length, 0);
  }
  const visible = parts.join("").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&");
  const expected = original.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&");
  assert.equal(visible, expected);
});

test("webhook wires Telegram migration service messages and Creator recovery commands", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(source, /extractTelegramChatMigration\(message\)/);
  assert.match(source, /getPendingTelegramChatMigration\(env\.DB, message\.chat\.id\)/);
  assert.match(source, /listBlockedTelegramUpdateTasks/);
  assert.match(source, /retryBlockedTelegramUpdateTask/);
  assert.match(source, /cancelBlockedTelegramUpdateTask/);
  assert.match(source, /error\?\.migrateToChatId/);
  assert.doesNotMatch(source, /zai_status|checkZaiConnection/);
});
