import test from "node:test";
import assert from "node:assert/strict";
import { createChatAgentTools } from "../src/agent-tools.js";

function mockDatabase({ allResult = { results: [] }, firstResult = null } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => allResult,
            first: async () => firstResult,
          };
        },
      };
    },
  };
}

test("selected-topic toolset cannot search messages outside its analysis snapshot", () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
    topicSourceIds: ["101", "102"],
  });
  const names = toolset.tools.map(tool => tool.name);
  assert.ok(names.includes("search_selected_topic_messages"));
  assert.ok(names.includes("count_selected_topic_participants"));
  assert.ok(names.includes("get_selected_topic_sources"));
  assert.ok(names.includes("get_chat_message_context"));
  assert.ok(names.includes("search_chat_messages"));
  assert.ok(names.includes("count_chat_participants"));
  assert.ok(names.includes("get_selected_topic_message_context"));
});

test("selected-topic search binds both the job and chat identifiers", async () => {
  const db = mockDatabase({
    allResult: {
      results: [{
        message_id: "101",
        message_date: "2026-12-20T10:00:00.000Z",
        text: "Разговор о космосе",
        sender_type: "user",
        reply_to_message_id: null,
        username: "tester",
        total_matches: 1,
      }],
    },
  });
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
  });
  const result = await toolset.execute("search_selected_topic_messages", {
    queries: ["космос"],
    limit: 10,
  });
  assert.equal(result.total_matching_messages, 1);
  assert.equal(result.messages[0].author, "@tester");
  assert.match(db.calls[0].sql, /jm\.job_id = \?/);
  assert.match(db.calls[0].sql, /jm\.chat_id = \?/);
  assert.deepEqual(db.calls[0].params.slice(0, 3), ["job-uuid", "-100123", "космос"]);
});

test("selected-topic participant count reports the exact query scope", async () => {
  const db = mockDatabase({
    firstResult: { participant_count: 4, matched_message_count: 17 },
  });
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
  });
  const result = await toolset.execute("count_selected_topic_participants", {
    queries: ["астероид", "космос"],
  });
  assert.equal(result.participant_count, 4);
  assert.equal(result.matched_message_count, 17);
  assert.match(result.scope, /не гарантированно полный подсчёт всей темы/);
  assert.deepEqual(db.calls[0].params, ["job-uuid", "-100123", "астероид", "космос"]);
});

test("ordinary chat search remains scoped to the active group and current message", async () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({
    db,
    chatId: "-100999",
    currentMessageId: 500,
  });
  await toolset.execute("search_chat_messages", { query: "план", limit: 7 });
  assert.match(db.calls[0].sql, /m\.chat_id = \?/);
  assert.match(db.calls[0].sql, /m\.message_id < \?/);
  assert.deepEqual(db.calls[0].params.slice(0, 3), ["-100999", 500, "план"]);
});

test("selected-topic message context is restricted to the analysis job while ordinary context remains available", async () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
  });
  await toolset.execute("get_selected_topic_message_context", {
    message_id: 101,
    before_count: 2,
    after_count: 2,
  });
  assert.equal(db.calls.length, 3);
  assert.ok(db.calls.every(call => call.sql.includes("history_analysis_job_messages")));
  assert.ok(db.calls.every(call => call.params.includes("job-uuid")));
  db.calls.length = 0;
  await toolset.execute("get_chat_message_context", {
    message_id: 101,
    before_count: 2,
    after_count: 2,
  });
  assert.equal(db.calls.length, 3);
  assert.ok(db.calls.every(call => !call.sql.includes("history_analysis_job_messages")));
});


function historyRow(messageId, text = "Сообщение") {
  return {
    message_id: String(messageId),
    message_date: "2026-12-23T10:00:00.000Z",
    text,
    sender_type: "user",
    reply_to_message_id: null,
    username: "tester",
    first_name: "Тест",
    last_name: null,
  };
}

test("cursor-paginated history reader returns a bounded chronological page and a continuation cursor", async () => {
  const db = mockDatabase({
    allResult: { results: [historyRow(102, "третье"), historyRow(101, "второе"), historyRow(100, "первое")] },
  });
  const toolset = createChatAgentTools({ db, chatId: "-100123", currentMessageId: 900 });

  assert.ok(toolset.tools.some(tool => tool.name === "read_chat_history_page"));
  const result = await toolset.execute("read_chat_history_page", { limit: 2 });

  assert.equal(result.returned_messages, 2);
  assert.equal(result.has_more, true);
  assert.equal(result.next_before_message_id, "101");
  assert.deepEqual(result.messages.map(message => message.message_id), ["101", "102"]);
  assert.deepEqual(db.calls[0].params, ["-100123", "900", 3]);
  assert.match(db.calls[0].sql, /m\.chat_id = \?/);
  assert.match(db.calls[0].sql, /m\.message_id < \?/);
  assert.match(db.calls[0].sql, /ORDER BY m\.message_id DESC LIMIT \?/);
});

test("history reader continues strictly before the previous page cursor", async () => {
  const db = mockDatabase({
    allResult: { results: [historyRow(99, "раньше"), historyRow(98, "ещё раньше")] },
  });
  const toolset = createChatAgentTools({ db, chatId: "-100123", currentMessageId: 900 });
  const result = await toolset.execute("read_chat_history_page", {
    before_message_id: 101,
    limit: 2,
  });

  assert.equal(result.has_more, false);
  assert.equal(result.next_before_message_id, null);
  assert.deepEqual(result.messages.map(message => message.message_id), ["98", "99"]);
  assert.deepEqual(db.calls[0].params, ["-100123", "101", 3]);
});

test("history reader author filter remains within the current chat and rejects cursors at or after the request", async () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({ db, chatId: "-100123", currentMessageId: 900 });

  await toolset.execute("read_chat_history_page", { author: "@tester", limit: 5 });
  assert.match(db.calls[0].sql, /u\.username, u\.first_name, u\.last_name/);
  assert.deepEqual(db.calls[0].params, ["-100123", "900", "tester", 6]);

  db.calls.length = 0;
  await assert.rejects(
    toolset.execute("read_chat_history_page", { before_message_id: 900 }),
    /Курсор должен указывать/,
  );
  assert.equal(db.calls.length, 0);
});


test("history reader exposes only the active-chat scope and a hard page-size cap", () => {
  const toolset = createChatAgentTools({
    db: mockDatabase(),
    chatId: "-100123",
    currentMessageId: 900,
  });
  const reader = toolset.tools.find(tool => tool.name === "read_chat_history_page");
  assert.ok(reader);
  assert.equal(reader.parameters.properties.limit.maximum, 10);
  assert.equal(reader.parameters.properties.limit.description.includes("по умолчанию 8"), true);
  assert.equal(Object.hasOwn(reader.parameters.properties, "chat_id"), false);
  assert.equal(Object.hasOwn(reader.parameters.properties, "chatId"), false);
});
