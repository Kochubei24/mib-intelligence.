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

test("selected-topic search reads only catalog source IDs and remains scoped to the active chat", async () => {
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
    topicSourceIds: ["101", "102"],
  });
  const result = await toolset.execute("search_selected_topic_messages", {
    queries: ["космос"],
    limit: 10,
  });
  assert.equal(result.total_matching_messages, 1);
  assert.equal(result.messages[0].author, "@tester");
  assert.equal(db.calls.length, 2);
  assert.deepEqual(db.calls[0].params, [["101", "102"], "-100123", 900]);
  assert.deepEqual(db.calls[1].params.slice(0, 4), [["101", "102"], "-100123", 900, "космос"]);
  assert.match(db.calls[1].sql, /m\\.chat_id = \\?/);
  assert.match(db.calls[1].sql, /selected\\.message_id/);
  assert.doesNotMatch(db.calls[1].sql, /history_analysis_job_messages/);
  assert.equal(result.source_coverage.requested_source_count, 2);
});

test("selected-topic participant count uses the same catalog source IDs and reports its bounded scope", async () => {
  const db = mockDatabase({
    allResult: { results: [historyRow(101)] },
    firstResult: { participant_count: 4, matched_message_count: 17 },
  });
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
    topicSourceIds: ["101", "102"],
  });
  const result = await toolset.execute("count_selected_topic_participants", {
    queries: ["астероид", "космос"],
  });
  assert.equal(result.participant_count, 4);
  assert.equal(result.matched_message_count, 17);
  assert.match(result.scope, /не полный подсчёт участников всей темы/);
  assert.equal(db.calls.length, 2);
  assert.deepEqual(db.calls[0].params, [["101", "102"], "-100123", 900]);
  assert.deepEqual(db.calls[1].params, [["101", "102"], "-100123", 900, "астероид", "космос"]);
  assert.doesNotMatch(db.calls[1].sql, /history_analysis_job_messages/);
  assert.match(db.calls[1].sql, /selected\\.message_id/);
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

test("selected-topic message context is restricted to catalog source IDs while ordinary context remains available", async () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
    topicSourceIds: ["101", "102"],
  });
  await toolset.execute("get_selected_topic_message_context", {
    message_id: 101,
    before_count: 2,
    after_count: 2,
  });
  assert.equal(db.calls.length, 3);
  assert.ok(db.calls.every(call => call.sql.includes("m.message_id = ANY(?::bigint[])")));
  assert.ok(db.calls.every(call => !call.sql.includes("history_analysis_job_messages")));
  assert.ok(db.calls.every(call => call.params.some(value => Array.isArray(value) && value.join(",") === "101,102")));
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


test("selected-topic source retrieval is pinned to catalog IDs after newer messages move the topic beyond the latest 100", async () => {
  const sourceIds = ["51321", "51322", "51323"];
  const db = mockDatabase({
    allResult: {
      results: [
        historyRow(51321, "исходное обсуждение видеоигр"),
        historyRow(51322, "ответ об игре"),
      ],
    },
  });
  const toolset = createChatAgentTools({
    db,
    chatId: "-1003730904025",
    currentMessageId: 51532,
    analysisJobId: "job-uuid",
    topicSourceIds: sourceIds,
  });

  const result = await toolset.execute("get_selected_topic_sources", {});

  assert.equal(result.source_count, 2);
  assert.deepEqual(result.messages.map(message => message.message_id), ["51321", "51322"]);
  assert.deepEqual(result.source_coverage, {
    requested_source_count: 3,
    available_source_count: 2,
    missing_source_count: 1,
    missing_source_ids: ["51323"],
    complete: false,
  });
  assert.match(db.calls[0].sql, /unnest\\(\\?::bigint\\[\\]\\)/);
  assert.match(db.calls[0].sql, /m\\.chat_id = \\?/);
  assert.doesNotMatch(db.calls[0].sql, /history_analysis_job_messages/);
  assert.deepEqual(db.calls[0].params, [sourceIds, "-1003730904025", 51532]);
});

test("selected-topic source coverage explicitly reports when retention deleted original messages", async () => {
  const db = mockDatabase({
    allResult: { results: [historyRow(51321, "исходное сообщение")] },
  });
  const toolset = createChatAgentTools({
    db,
    chatId: "-1003730904025",
    currentMessageId: 51532,
    analysisJobId: "job-uuid",
    topicSourceIds: ["51321", "51322"],
  });

  const result = await toolset.execute("search_selected_topic_messages", {
    queries: ["исходное"],
  });

  assert.equal(result.source_coverage.complete, false);
  assert.equal(result.source_coverage.missing_source_count, 1);
  assert.deepEqual(result.source_coverage.missing_source_ids, ["51322"]);
});

test("selected-topic source IDs are normalized, deduplicated, and bounded", async () => {
  const db = mockDatabase({ allResult: { results: [historyRow(101)] } });
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
    topicSourceIds: ["101", "101", "bad", "-1", "102"],
  });

  const result = await toolset.execute("get_selected_topic_sources", {});
  assert.deepEqual(result.source_coverage, {
    requested_source_count: 2,
    available_source_count: 1,
    missing_source_count: 1,
    missing_source_ids: ["102"],
    complete: false,
  });
  assert.deepEqual(db.calls[0].params, [["101", "102"], "-100123", 900]);
});
