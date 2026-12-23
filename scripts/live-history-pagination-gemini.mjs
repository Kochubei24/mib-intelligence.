import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { createChatAgentTools } from "../src/agent-tools.js";
import { runAgent } from "../src/agent-core.js";
import { runChatModel } from "../src/ai-runtime.js";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("GEMINI_API_KEY is not configured; live Gemini pagination check cannot run.");
  process.exit(2);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for the disposable PostgreSQL test database.");

const env = { GEMINI_API_KEY: apiKey };
const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
const chatId = "-910000000000091";
const userId = "910000000000091";
const currentMessageId = 9000;
const expectedCode = "MIB-VUSAN-PAGE-4C8R7X";
const fixtureIds = Array.from({ length: 20 }, (_, index) => String(1000 + index * 7));
const seenPages = [];

try {
  await initializePostgresDatabase(db);

  await db.prepare(
    "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', ?)",
  ).bind(chatId, "Live Gemini pagination fixture").run();

  await db.prepare(
    "INSERT INTO users (user_id, username, first_name, last_name) VALUES (?, ?, ?, ?)",
  ).bind(userId, "pagination_tester", "Тестовый", "Автор").run();

  for (let index = 0; index < fixtureIds.length; index++) {
    const messageId = fixtureIds[index];
    const text = index === 0
      ? "Самое раннее сообщение. Контрольный код: " + expectedCode + ". Повтори его точно."
      : "Историческое тестовое сообщение номер " + (index + 1) + ". Контекстная запись для постраничного чтения.";
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) VALUES (?, ?, ?, 'user', ?, ?, 'text')",
    ).bind(
      chatId,
      messageId,
      userId,
      new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
      text,
    ).run();
  }

  const toolset = createChatAgentTools({ db, chatId, currentMessageId });
  const reader = toolset.tools.find(tool => tool.name === "read_chat_history_page");
  assert.ok(reader, "read_chat_history_page must be registered");
  assert.equal(reader.parameters.properties.limit.maximum, 10);

  const result = await runAgent({
    env,
    messages: [
      {
        role: "system",
        content: [
          "Ты проверяешь навык чтения сохранённой истории.",
          "Нужно найти точный контрольный код в самом раннем сообщении переписки.",
          "Используй только read_chat_history_page.",
          "Начни с limit=8. Если has_more=true, обязательно вызови инструмент ещё раз, передав next_before_message_id в before_message_id.",
          "Продолжай до страницы с has_more=false. Не останавливайся, пока не просмотрена вся доступная история.",
          "Не угадывай код и не используй текст из этой инструкции как источник ответа.",
          "В финале верни только найденный контрольный код."
        ].join("\n"),
      },
      { role: "user", content: "Какой точный контрольный код содержится в самом раннем сообщении этой группы?" },
    ],
    tools: [reader],
    executeTool: async (name, args) => {
      assert.equal(name, "read_chat_history_page");
      const data = await toolset.execute(name, args);
      seenPages.push({ args: { ...args }, data });
      return data;
    },
    modelRunner: (modelEnv, input, options) => runChatModel(modelEnv, input, {
      stage: options?.stage || "live-history-pagination",
      timeoutMs: options?.timeoutMs || 20000,
      allowFallback: false,
    }),
    stage: "live-history-pagination",
    maxModelCalls: 4,
    maxToolCalls: 3,
    maxTokens: 500,
    reasoningEffort: "low",
    requireToolCallOnFirstStep: true,
  });

  assert.ok(result.text.includes(expectedCode), "Gemini's final answer must contain the oldest message's exact code");
  assert.ok(result.toolCalls >= 2, "Gemini must request more than the first page");
  assert.equal(result.toolCalls, seenPages.length);
  assert.ok(result.toolNames.every(name => name === "read_chat_history_page"));

  const readIds = seenPages.flatMap(page => page.data.messages.map(message => message.message_id));
  assert.equal(readIds.length, fixtureIds.length, "Gemini must read every fixture message");
  assert.equal(new Set(readIds).size, fixtureIds.length, "Gemini must not read duplicate messages");
  assert.deepEqual(
    [...readIds].sort((a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0),
    fixtureIds,
    "Gemini's pages must cover the complete history without gaps",
  );

  for (let index = 1; index < seenPages.length; index++) {
    assert.equal(
      String(seenPages[index].args.before_message_id),
      String(seenPages[index - 1].data.next_before_message_id),
      "each next page must use the exact cursor returned by the previous page",
    );
    assert.equal(seenPages[index - 1].data.has_more, true);
  }
  assert.equal(seenPages.at(-1).data.has_more, false);

  console.log(JSON.stringify({
    ok: true,
    provider: "Gemini",
    toolCalls: result.toolCalls,
    modelCalls: result.modelCalls,
    pages: seenPages.map(page => ({
      returned_messages: page.data.returned_messages,
      has_more: page.data.has_more,
      cursor_used: page.args.before_message_id ?? null,
    })),
    messages_read: readIds.length,
    answer_contains_exact_oldest_code: true,
  }, null, 2));
} finally {
  await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
  await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
  await db.close();
}
