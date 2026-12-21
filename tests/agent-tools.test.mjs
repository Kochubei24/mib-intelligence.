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
  assert.ok(!names.includes("search_chat_messages"));
  assert.ok(!names.includes("count_chat_participants"));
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
