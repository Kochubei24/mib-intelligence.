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

test("ordinary chat search accepts multiple phrases and remains scoped to the active group and current message", async () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({
    db,
    chatId: "-100999",
    currentMessageId: 500,
  });
  await toolset.execute("search_chat_messages", {
    queries: ["бот", "помощник", "API"],
    per_side_limit: 2,
  });
  assert.match(db.calls[0].sql, /unnest\(\?::text\[\]\)/);
  assert.match(db.calls[0].sql, /m\.chat_id = \?/);
  assert.match(db.calls[0].sql, /m\.message_id < \?/);
  assert.match(db.calls[0].sql, /oldest_rank/);
  assert.match(db.calls[0].sql, /newest_rank/);
  assert.match(db.calls[0].sql, /matched_count <= 30/);
  assert.match(db.calls[0].sql, /FLOOR\(\(matched_count \+ 1\)/);
  assert.deepEqual(db.calls[0].params, [["бот", "помощник", "API"], "-100999", 500, 2, 2]);
});

test("ordinary chat search balances early and recent hits and deduplicates messages across phrases", async () => {
  const db = mockDatabase({
    allResult: {
      results: [
        {
          search_query: "бот", search_ordinal: 1, matched_count: 12,
          oldest_rank: 1, newest_rank: 12, message_id: "101",
          message_date: "2026-12-01T10:00:00.000Z", text: "Исходное описание бота",
          sender_type: "user", reply_to_message_id: null, username: "alice",
        },
        {
          search_query: "бот", search_ordinal: 1, matched_count: 12,
          oldest_rank: 6, newest_rank: 7, message_id: "500",
          message_date: "2026-12-15T10:00:00.000Z", text: "Центральное обсуждение бота",
          sender_type: "user", reply_to_message_id: null, username: "carol",
        },
        {
          search_query: "бот", search_ordinal: 1, matched_count: 12,
          oldest_rank: 12, newest_rank: 1, message_id: "900",
          message_date: "2026-12-21T10:00:00.000Z", text: "Позднее обсуждение бота",
          sender_type: "user", reply_to_message_id: null, username: "bob",
        },
        {
          search_query: "помощник", search_ordinal: 2, matched_count: 3,
          oldest_rank: 1, newest_rank: 3, message_id: "101",
          message_date: "2026-12-01T10:00:00.000Z", text: "Исходное описание бота",
          sender_type: "user", reply_to_message_id: null, username: "alice",
        },
        {
          search_query: "помощник", search_ordinal: 2, matched_count: 3,
          oldest_rank: 2, newest_rank: 2, message_id: "500",
          message_date: "2026-12-15T10:00:00.000Z", text: "Обсуждение помощника",
          sender_type: "user", reply_to_message_id: null, username: "carol",
        },
      ],
    },
  });
  const toolset = createChatAgentTools({
    db,
    chatId: "-100999",
    currentMessageId: 1000,
  });
  const result = await toolset.execute("search_chat_messages", {
    queries: ["бот", "помощник"],
    per_side_limit: 2,
  });

  assert.deepEqual(result.query_results, [
    { query: "бот", matched_count: 12, returned_message_ids: ["101", "500", "900"] },
    { query: "помощник", matched_count: 3, returned_message_ids: ["101", "500"] },
  ]);
  assert.equal(result.returned_messages, 3);
  assert.deepEqual(result.messages.map(message => message.message_id), ["101", "500", "900"]);
  assert.deepEqual(result.messages[0].matched_queries, ["бот", "помощник"]);
  assert.equal(result.messages[0].author, "@alice");
  assert.equal(result.messages[0].text, "Исходное описание бота");
  assert.equal(result.messages[1].text, "Центральное обсуждение бота");
});

test("ordinary chat search returns every match for a low-frequency exact phrase", async () => {
  const db = mockDatabase({
    allResult: {
      results: [
        { search_query:"шанс выпадения", search_ordinal:1, matched_count:4, oldest_rank:1, newest_rank:4,
          message_id:"201", message_date:"2026-12-01T10:00:00.000Z", text:"Запрос про шанс выпадения",
          sender_type:"user", reply_to_message_id:null, username:"alice" },
        { search_query:"шанс выпадения", search_ordinal:1, matched_count:4, oldest_rank:2, newest_rank:3,
          message_id:"202", message_date:"2026-12-02T10:00:00.000Z", text:"Уточнение задачи",
          sender_type:"user", reply_to_message_id:null, username:"bob" },
        { search_query:"шанс выпадения", search_ordinal:1, matched_count:4, oldest_rank:3, newest_rank:2,
          message_id:"203", message_date:"2026-12-03T10:00:00.000Z", text:"Продолжение обсуждения",
          sender_type:"user", reply_to_message_id:null, username:"carol" },
        { search_query:"шанс выпадения", search_ordinal:1, matched_count:4, oldest_rank:4, newest_rank:1,
          message_id:"204", message_date:"2026-12-04T10:00:00.000Z", text:"Последний ответ",
          sender_type:"user", reply_to_message_id:null, username:"alice" },
      ],
    },
  });
  const toolset=createChatAgentTools({db,chatId:"-100999",currentMessageId:1000});
  const result=await toolset.execute("search_chat_messages",{queries:["шанс выпадения"]});
  assert.equal(result.query_results[0].matched_count,4);
  assert.deepEqual(result.query_results[0].returned_message_ids,["201","202","203","204"]);
  assert.deepEqual(result.messages.map(message=>message.message_id),["201","202","203","204"]);
});

test("batch message context retrieves full texts for multiple IDs in one group-scoped query", async () => {
  const db = mockDatabase({
    allResult: {
      results: [
        {
          message_id: "101",
          message_date: "2026-12-01T10:00:00.000Z",
          text: "Полный исходный текст первого сообщения, который длиннее краткого поискового фрагмента.",
          sender_type: "user",
          reply_to_message_id: null,
          username: "alice",
        },
        {
          message_id: "103",
          message_date: "2026-12-03T10:00:00.000Z",
          text: "Полный исходный текст третьего сообщения.",
          sender_type: "user",
          reply_to_message_id: "102",
          username: "bob",
        },
      ],
    },
  });
  const toolset = createChatAgentTools({
    db,
    chatId: "-100999",
    currentMessageId: 500,
  });
  const result = await toolset.execute("get_chat_message_contexts", {
    message_ids: [101, 102, 103],
  });

  assert.equal(result.requested_count, 3);
  assert.equal(result.found_count, 2);
  assert.deepEqual(result.missing_message_ids, ["102"]);
  assert.deepEqual(result.messages.map(message => message.message_id), ["101", "103"]);
  assert.match(result.messages[0].text, /длиннее краткого поискового фрагмента/);
  assert.ok(db.calls[0].sql.includes("m.chat_id = ?"));
  assert.ok(db.calls[0].sql.includes("m.message_id = ANY(?::bigint[])"));
  assert.ok(db.calls[0].sql.includes("m.message_id < ?"));
  assert.deepEqual(db.calls[0].params, ["-100999", ["101", "102", "103"], 500]);
});

test("batch message context rejects empty and oversized ID lists", async () => {
  const toolset = createChatAgentTools({
    db: mockDatabase(),
    chatId: "-100999",
    currentMessageId: 500,
  });
  await assert.rejects(
    toolset.execute("get_chat_message_contexts", { message_ids: [] }),
    /от одного до 15/
  );
  await assert.rejects(
    toolset.execute("get_chat_message_contexts", {
      message_ids: Array.from({ length: 16 }, (_, index) => index + 1),
    }),
    /от одного до 15/
  );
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


test("ordinary chat search distributes its shared result cap across every query", async () => {
  const rows = [];
  const queries = ["бот", "помощник", "API", "токены", "ограничения"];
  for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
    for (let hit = 0; hit < 30; hit++) {
      const id = String(1000 + queryIndex * 100 + hit);
      rows.push({
        search_query: queries[queryIndex],
        search_ordinal: queryIndex + 1,
        matched_count: 30,
        oldest_rank: hit + 1,
        newest_rank: 12 - hit,
        message_id: id,
        message_date: "2026-12-20T10:00:00.000Z",
        text: "Совпадение по запросу " + queries[queryIndex] + " №" + hit,
        sender_type: "user",
        reply_to_message_id: null,
        username: "user" + queryIndex,
      });
    }
  }
  const toolset = createChatAgentTools({
    db: mockDatabase({ allResult: { results: rows } }),
    chatId: "-100999",
    currentMessageId: 2000,
  });
  const result = await toolset.execute("search_chat_messages", { queries });

  assert.equal(result.returned_messages, 35);
  assert.deepEqual(
    result.query_results.map(item => item.returned_message_ids.length),
    [7, 7, 7, 7, 7],
  );
  for (let index = 0; index < result.query_results.length; index++) {
    const item = result.query_results[index];
    assert.equal(item.matched_count, 30);
    assert.ok(item.returned_message_ids.includes(String(1000 + index * 100)));
    assert.ok(item.returned_message_ids.includes(String(1029 + index * 100)));
  }
  assert.equal(new Set(result.messages.map(item => item.message_id)).size, 35);
});


test("batch context marks clipped source text instead of treating an excerpt as complete", async () => {
  const longText = "x".repeat(700);
  const toolset = createChatAgentTools({
    db: mockDatabase({
      allResult: {
        results: [{
          message_id: "701",
          message_date: "2026-12-20T10:00:00.000Z",
          text: longText,
          sender_type: "user",
          reply_to_message_id: null,
          username: "alice",
        }],
      },
    }),
    chatId: "-100999",
    currentMessageId: 900,
  });
  const result = await toolset.execute("get_chat_message_contexts", { message_ids: [701] });
  assert.equal(result.messages[0].text.length, 500);
  assert.equal(result.messages[0].text_length, 700);
  assert.equal(result.messages[0].text_truncated, true);
});

test("single-message context opens an untruncated source message up to 4096 characters", async () => {
  const longText = "Исходный текст. ".repeat(70);
  const row = {
    message_id: "702",
    message_date: "2026-12-20T10:00:00.000Z",
    text: longText,
    sender_type: "user",
    reply_to_message_id: null,
    username: "alice",
  };
  const db = {
    prepare(sql) {
      return {
        bind() {
          return {
            all: async () => ({
              results: sql.includes("m.message_id = ?") ? [row] : [],
            }),
          };
        },
      };
    },
  };
  const toolset = createChatAgentTools({
    db,
    chatId: "-100999",
    currentMessageId: 900,
  });
  const result = await toolset.execute("get_chat_message_context", {
    message_id: 702,
    before_count: 0,
    after_count: 0,
  });
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].text, longText);
  assert.equal(result.messages[0].text_length, longText.length);
  assert.equal(result.messages[0].text_truncated, false);
});
