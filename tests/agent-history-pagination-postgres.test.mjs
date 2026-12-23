import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { createChatAgentTools } from "../src/agent-tools.js";
import { runAgent } from "../src/agent-core.js";

// Never point an integration test at an arbitrary DATABASE_URL from a developer
// shell. CI uses its disposable PostgreSQL service; local runs must opt in
// explicitly with MIB_TEST_DATABASE_URL.
const databaseUrl = process.env.MIB_TEST_DATABASE_URL ||
  (process.env.CI === "true" ? process.env.DATABASE_URL : null);

function functionCall(name, args, id) {
  return {
    choices: [{
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }],
      },
    }],
  };
}

function sortIds(values) {
  return [...values].sort((left, right) => BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0);
}

test("PostgreSQL history pagination is isolated, gap-free, bounded, and chainable by the agent", {
  skip: !databaseUrl,
  timeout: 30_000,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = "-910000000000001";
  const otherChatId = "-910000000000002";
  const userId = "910000000000001";
  const otherUserId = "910000000000002";
  const currentMessageId = 5000;
  const messageIds = Array.from({ length: 20 }, (_, index) => String(1000 + index * 3));
  let initialized = false;

  try {
    await initializePostgresDatabase(db);
    initialized = true;

    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', ?), (?, 'supergroup', ?)",
    ).bind(chatId, "Pagination integration test", otherChatId, "Isolation control chat").run();

    await db.prepare(
      "INSERT INTO users (user_id, username, first_name, last_name) VALUES (?, ?, ?, ?), (?, ?, ?, ?)",
    ).bind(userId, "tester", "Тестовый", "Автор", otherUserId, "other", "Другой", "Автор").run();

    for (let index = 0; index < messageIds.length; index++) {
      const id = messageIds[index];
      const authorId = index % 2 === 0 ? userId : otherUserId;
      const timestamp = new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString();
      await db.prepare(
        "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) VALUES (?, ?, ?, 'user', ?, ?, 'text')",
      ).bind(chatId, id, authorId, timestamp, "Историческое сообщение #" + (index + 1)).run();
    }

    // The current request and a later message must both stay outside the read.
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) VALUES (?, ?, ?, 'user', NOW(), ?, 'text'), (?, ?, ?, 'user', NOW(), ?, 'text')",
    ).bind(chatId, currentMessageId, userId, "Сам текущий запрос", chatId, 5001, userId, "Сообщение после запроса").run();

    // Same and lower message IDs in another chat must never leak into this read.
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) VALUES (?, ?, ?, 'user', NOW(), ?, 'text')",
    ).bind(otherChatId, messageIds[0], otherUserId, "Секрет другого чата").run();

    const toolset = createChatAgentTools({ db, chatId, currentMessageId });
    const reader = toolset.tools.find(tool => tool.name === "read_chat_history_page");
    assert.ok(reader);
    assert.equal(Object.hasOwn(reader.parameters.properties, "chat_id"), false);
    assert.equal(reader.parameters.properties.limit.maximum, 10);

    // The default page is 8 and the result advertises a continuation cursor.
    const defaultPage = await toolset.execute("read_chat_history_page", {});
    assert.equal(defaultPage.returned_messages, 8);
    assert.equal(defaultPage.has_more, true);
    assert.ok(defaultPage.next_before_message_id);
    assert.deepEqual(
      defaultPage.messages.map(message => message.message_id),
      sortIds(defaultPage.messages.map(message => message.message_id)),
    );

    // The executable handler also clamps oversized requests to the hard cap.
    const cappedPage = await toolset.execute("read_chat_history_page", { limit: 999 });
    assert.equal(cappedPage.returned_messages, 10);

    // Walk all pages exactly as a caller would, following the previous cursor.
    const pages = [];
    const allMessages = [];
    let cursor = null;
    for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
      const page = await toolset.execute("read_chat_history_page", {
        ...(cursor ? { before_message_id: cursor } : {}),
      });
      pages.push(page);
      allMessages.push(...page.messages);
      assert.equal(page.returned_messages, page.messages.length);
      assert.equal(page.has_more, page.next_before_message_id != null);
      assert.deepEqual(
        page.messages.map(message => message.message_id),
        sortIds(page.messages.map(message => message.message_id)),
      );
      cursor = page.next_before_message_id;
      if (!page.has_more) break;
    }

    assert.equal(pages.length, 3);
    assert.equal(allMessages.length, messageIds.length);
    const traversedIds = allMessages.map(message => message.message_id);
    assert.equal(new Set(traversedIds).size, messageIds.length, "pages must not repeat messages");
    assert.deepEqual(sortIds(traversedIds), messageIds);
    assert.ok(allMessages.every(message => BigInt(message.message_id) < BigInt(currentMessageId)));
    assert.ok(allMessages.every(message => message.text !== "Секрет другого чата"));
    assert.ok(allMessages.every(message => !message.text.includes("текущий запрос")));
    assert.ok(allMessages.every(message => !message.text.includes("после запроса")));

    // @username and plain username must resolve to the same author.
    const byAtUsername = await toolset.execute("read_chat_history_page", {
      author: "@tester",
      limit: 10,
    });
    assert.equal(byAtUsername.returned_messages, 10);
    assert.equal(byAtUsername.has_more, false);
    assert.ok(byAtUsername.messages.every(message => message.author === "@tester"));

    const byName = await toolset.execute("read_chat_history_page", {
      author: "Тестовый",
      limit: 10,
    });
    assert.equal(byName.returned_messages, 10);
    assert.ok(byName.messages.every(message => message.author === "@tester"));

    // Empty/end-of-history and invalid-cursor cases.
    const emptyPage = await toolset.execute("read_chat_history_page", { before_message_id: 1 });
    assert.equal(emptyPage.returned_messages, 0);
    assert.equal(emptyPage.has_more, false);
    assert.equal(emptyPage.next_before_message_id, null);
    await assert.rejects(
      toolset.execute("read_chat_history_page", { before_message_id: currentMessageId }),
      /Курсор должен указывать/,
    );

    // Exercise the actual runAgent loop over the same PostgreSQL-backed tool.
    // Three page reads match MIB's current per-turn tool budget.
    let modelCalls = 0;
    const agentResult = await runAgent({
      messages: [{ role: "user", content: "Прочитай сохранённую историю для проверки." }],
      tools: toolset.tools,
      executeTool: toolset.execute,
      maxModelCalls: 4,
      maxToolCalls: 3,
      requireToolCallOnFirstStep: true,
      modelRunner: async (_env, input) => {
        modelCalls++;
        if (modelCalls <= 3) {
          const previousToolResult = input.messages.filter(message => message.role === "tool").at(-1);
          let args = { limit: 8 };
          if (previousToolResult) {
            const parsed = JSON.parse(previousToolResult.content);
            assert.equal(parsed.ok, true);
            assert.equal(parsed.data.has_more, true);
            args = { ...args, before_message_id: parsed.data.next_before_message_id };
          }
          return functionCall("read_chat_history_page", args, "page-" + modelCalls);
        }

        assert.equal(input.tool_choice, "none");
        const toolResults = input.messages
          .filter(message => message.role === "tool")
          .map(message => JSON.parse(message.content));
        assert.equal(toolResults.length, 3);
        assert.ok(toolResults.every(result => result.ok === true));
        const agentPages = toolResults.map(result => result.data);
        assert.deepEqual(agentPages.map(page => page.returned_messages), [8, 8, 4]);
        assert.equal(agentPages[2].has_more, false);
        const agentIds = agentPages.flatMap(page => page.messages.map(message => message.message_id));
        assert.equal(agentIds.length, messageIds.length);
        assert.equal(new Set(agentIds).size, messageIds.length);
        assert.deepEqual(sortIds(agentIds), messageIds);
        return { choices: [{ message: { content: "Прочитано 20 сообщений без пропусков и повторов." } }] };
      },
    });

    assert.equal(agentResult.text, "Прочитано 20 сообщений без пропусков и повторов.");
    assert.equal(agentResult.modelCalls, 4);
    assert.equal(agentResult.toolCalls, 3);
    assert.deepEqual(agentResult.toolNames, [
      "read_chat_history_page",
      "read_chat_history_page",
      "read_chat_history_page",
    ]);
  } finally {
    if (initialized) {
      await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(chatId, otherChatId).run()
        .catch(() => {});
      await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(userId, otherUserId).run()
        .catch(() => {});
    }
    await db.close();
  }
});
