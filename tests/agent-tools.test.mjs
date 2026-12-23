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
  assert.equal(names.includes("get_chat_participant_profile"), false,
    "historical selected-topic analysis must not read a newer current participant profile");
  assert.equal(names.includes("get_chat_pair_interactions"), false,
    "historical selected-topic analysis must not inspect reply relationships outside its snapshot");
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
  assert.match(db.calls[1].sql, /m\.chat_id = \?/);
  assert.match(db.calls[1].sql, /selected\.message_id/);
  assert.doesNotMatch(db.calls[1].sql, /history_analysis_job_messages/);
  assert.equal(result.source_coverage.requested_source_count, 2);
});

test("selected-topic participant count uses the same catalog source IDs and reports its bounded scope", async () => {
  const db = mockDatabase({
    allResult: { results: [{ message_id: "101" }] },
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
  assert.match(db.calls[1].sql, /selected\.message_id/);
});

test("slash-command search recognizes command lists and filters fuzzy game-word matches", async () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({
    db,
    chatId: "-100999",
    currentMessageId: 500,
  });

  await toolset.execute("search_chat_messages", { queries: ["команды"] });

  const sql = db.calls[0].sql;
  assert.ok(sql.includes("terms.query ~* '(команд|slash|слеш)'"));
  assert.ok(sql.includes("m.text ~* '(^|[^[:alnum:]_])/[a-z][a-z0-9_-]{1,}'"));
  assert.ok(sql.includes("THEN 'command_list'"));
  assert.ok(sql.includes("THEN 3.0"));
  assert.ok(
    sql.includes("AND (terms.query !~* '(команд|slash|слеш)' OR m.text ~*"),
    "command-intent queries must not accept a fuzzy match such as 'командная потасовка' without slash commands",
  );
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
  assert.match(db.calls[0].sql, /to_tsvector\('russian'/);
  assert.match(db.calls[0].sql, /to_tsvector\('english'/);
  assert.ok(db.calls[0].sql.includes("lower(m.text) %>> lower(terms.query)"));
  assert.ok(db.calls[0].sql.includes("strict_word_similarity(lower(terms.query), lower(m.text))"));
  assert.ok(db.calls[0].sql.includes("char_length(terms.query) >= 4"));
  assert.match(db.calls[0].sql, /plainto_tsquery\('russian'/);
  assert.match(db.calls[0].sql, /relevance_rank <= 20/);
  assert.match(db.calls[0].sql, /to_tsvector\(\x27english\x27, COALESCE\(m\.text, \x27\x27\)\)\) @@ terms\.normalized_query/);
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

test("chat search preserves trusted bot sender type and does not disguise it as a user", async () => {
  const db = mockDatabase({
    allResult: {
      results: [{
        search_query: "ответ MIB",
        search_ordinal: 1,
        matched_count: 1,
        relevance_rank: 1,
        oldest_rank: 1,
        newest_rank: 1,
        message_id: "701",
        message_date: "2026-12-21T10:00:00.000Z",
        text: "Ответ MIB",
        sender_type: "bot",
        reply_to_message_id: null,
        username: null,
      }],
    },
  });
  const toolset = createChatAgentTools({ db, chatId: "-100999", currentMessageId: 900 });
  const result = await toolset.execute("search_chat_messages", { queries: ["ответ MIB"] });
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].author, "MIB");
  assert.equal(result.messages[0].sender_type, "bot");
});

test("high-frequency hybrid search preserves top relevance and timeline anchors under the shared 35-hit budget", async () => {
  const queries = Array.from({ length: 8 }, (_value, index) => "термин" + index);
  const rows = [];
  for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
    const base = (queryIndex + 1) * 1000;
    const top = Array.from({ length: 20 }, (_value, index) => ({
      search_query: queries[queryIndex],
      search_ordinal: queryIndex + 1,
      matched_count: 100,
      relevance_rank: index + 1,
      oldest_rank: index + 2,
      newest_rank: 99 - index,
      message_id: String(base + index + 10),
      message_date: "2026-12-01T10:00:00.000Z",
      text: "Релевантное сообщение " + index,
      sender_type: "user",
      reply_to_message_id: null,
      username: "participant" + queryIndex,
      match_type: "full_text",
      relevance_score: 1 - index / 100,
    }));
    rows.push(...top, {
      search_query: queries[queryIndex],
      search_ordinal: queryIndex + 1,
      matched_count: 100,
      relevance_rank: 21,
      oldest_rank: 1,
      newest_rank: 100,
      message_id: String(base + 1),
      message_date: "2026-11-01T10:00:00.000Z",
      text: "Самое раннее совпадение",
      sender_type: "user",
      reply_to_message_id: null,
      username: "participant" + queryIndex,
      match_type: "exact",
      relevance_score: 0.1,
    }, {
      search_query: queries[queryIndex],
      search_ordinal: queryIndex + 1,
      matched_count: 100,
      relevance_rank: 22,
      oldest_rank: 100,
      newest_rank: 1,
      message_id: String(base + 2),
      message_date: "2026-12-20T10:00:00.000Z",
      text: "Самое позднее совпадение",
      sender_type: "user",
      reply_to_message_id: null,
      username: "participant" + queryIndex,
      match_type: "exact",
      relevance_score: 0.1,
    }, {
      search_query: queries[queryIndex],
      search_ordinal: queryIndex + 1,
      matched_count: 100,
      relevance_rank: 23,
      oldest_rank: 51,
      newest_rank: 50,
      message_id: String(base + 3),
      message_date: "2026-12-10T10:00:00.000Z",
      text: "Центральное совпадение",
      sender_type: "user",
      reply_to_message_id: null,
      username: "participant" + queryIndex,
      match_type: "full_text",
      relevance_score: 0.05,
    });
  }
  const db = mockDatabase({ allResult: { results: rows } });
  const toolset = createChatAgentTools({
    db,
    chatId: "-100999",
    currentMessageId: 999999,
  });
  const result = await toolset.execute("search_chat_messages", {
    queries,
  });

  assert.equal(result.returned_messages, 35);
  for (let queryIndex = 0; queryIndex < 3; queryIndex++) {
    const ids = result.query_results[queryIndex].returned_message_ids;
    const base = (queryIndex + 1) * 1000;
    assert.ok(ids.includes(String(base + 10)), "highest relevance candidate is retained");
    assert.ok(ids.includes(String(base + 11)), "second relevance candidate is retained");
    assert.ok(ids.includes(String(base + 1)), "oldest timeline anchor is retained");
    assert.ok(ids.includes(String(base + 2)), "newest timeline anchor is retained");
    assert.ok(ids.includes(String(base + 3)), "middle timeline anchor is retained");
  }
  assert.ok(result.messages.every(message => Array.isArray(message.match_types)));
  assert.ok(result.messages.some(message => message.match_types.includes("full_text")));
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

test("selected-topic message context is restricted to catalog source IDs while ordinary context remains available", async () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
    topicSourceIds: ["101", "102"],
  });
  const context = await toolset.execute("get_selected_topic_message_context", {
    message_id: 101,
    before_count: 2,
    after_count: 2,
  });
  assert.equal(db.calls.length, 4);
  assert.ok(db.calls.slice(0, 3).every(call => call.sql.includes("m.message_id = ANY(?::bigint[])")));
  assert.ok(db.calls.every(call => !call.sql.includes("history_analysis_job_messages")));
  assert.ok(db.calls.slice(0, 3).every(call => call.params.some(value => Array.isArray(value) && value.join(",") === "101,102")));
  assert.equal(context.source_coverage.requested_source_count, 2);
  assert.equal(context.source_coverage.available_source_count, 0);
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


test("participant memory lookup is available to the group agent and explicitly labels ambiguity", async () => {
  const toolset = createChatAgentTools({
    db: mockDatabase({
      allResult: {
        results: [
          { user_id: "101", username: "alice", first_name: "Alice", last_name: null, profile: { self_reported: [] }, message_count: 18, last_message_at: "2026-12-21T10:00:00.000Z" },
          { user_id: "102", username: "alice_other", first_name: "Alice", last_name: "Petrova", profile: null, message_count: 7, last_message_at: "2026-12-20T10:00:00.000Z" },
        ],
      },
    }),
    chatId: "-100123",
    currentMessageId: 900,
  });
  const definition = toolset.tools.find(item => item.name === "get_chat_participant_profile");
  assert.ok(definition, "the group agent must be able to retrieve saved profiles of other participants");
  assert.deepEqual(definition.parameters.required, ["participant"]);
  const result = await toolset.execute("get_chat_participant_profile", { participant: "Alice" });
  assert.equal(result.found, true);
  assert.equal(result.ambiguous, true);
  assert.equal(result.matches.length, 2);
  assert.ok(result.matches.every(item => item.name.includes("Alice")));
  assert.equal("facts" in result, false);
  assert.equal("user_id" in result.matches[0], false);
  assert.match(result.note, /уточни/u);
  assert.match(toolset.tools.find(item => item.name === "get_chat_participant_profile").description, /непроверенн/u);
});

test("participant memory lookup returns curated facts but withholds third-party opinions by default", async () => {
  const profile = {
    self_reported: [{
      text: "Предпочитает спокойные игры",
      confidence: "high",
      basis: "self_reported",
      source_message_ids: ["101", "102", "103", "104", "105", "106", "107"],
      creator_edit: { by_user_id: "7001", note: "private creator note" },
    }],
    interests: [{ text: "Интересуется стратегическими играми", confidence: "medium", basis: "repeated_pattern", source_message_ids: ["103"] }],
    communication_style: [],
    values: [],
    observed_behaviors: [],
    personality_traits: [],
    third_party_opinions: [{
      text: "Надёжный партнёр по игре",
      by_user_id: "202",
      confidence: "unverified",
      source_message_ids: ["204"],
    }],
  };
  const calls = [];
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => ({
              results: [{
                user_id: "101",
                username: "alice",
                first_name: "Alice",
                last_name: null,
                message_count: 33,
                last_message_at: "2026-12-21T11:00:00.000Z",
              }],
            }),
            first: async () => ({
              profile,
              revision: 4,
              analyzed_through_message_id: "500",
              profile_updated_at: "2026-12-21T12:00:00.000Z",
            }),
          };
        },
      };
    },
  };
  const toolset = createChatAgentTools({ db, chatId: "-100123", currentMessageId: 501 });
  const result = await toolset.execute("get_chat_participant_profile", { participant: "@alice" });

  assert.equal(result.found, true);
  assert.equal(result.ambiguous, false);
  assert.deepEqual(result.participant, {
    name: "Alice",
    username: "@alice",
    message_count: 33,
    last_message_at: "2026-12-21T11:00:00.000Z",
  });
  assert.equal(result.profile_revision, 4);
  assert.equal(result.analyzed_through_message_id, "500");
  assert.deepEqual(result.facts.self_reported, [{
    text: "Предпочитает спокойные игры",
    confidence: "high",
    basis: "self_reported",
    source_message_count: 7,
    source_message_ids: ["105", "106", "107"],
  }]);
  assert.equal(result.fact_counts.self_reported, 1);
  assert.deepEqual(result.facts.interests[0].source_message_ids, ["103"]);
  assert.equal("third_party_opinions" in result, false);
  assert.doesNotMatch(JSON.stringify(result), /creator note|by_user_id|user_id|7001/u);
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /WITH participant_ids/u);
  assert.match(calls[0].sql, /blocked_users/u);
  assert.match(calls[0].sql, /message_id < \?/u);
  assert.deepEqual(calls[0].params, [
    "-100123", 501, "-100123", 501, "-100123", 501, "-100123", 501, "-100123", 501,
    "alice", "alice", "alice", "alice",
  ]);
  assert.match(calls[1].sql, /FROM participant_profiles WHERE chat_id = \?/u);
  assert.match(calls[1].sql, /analyzed_through_message_id IS NULL OR analyzed_through_message_id < \?/u);
  assert.deepEqual(calls[1].params, ["-100123", "101", 501]);
});

test("participant memory lookup includes third-party opinions only on explicit request and resolves their authors", async () => {
  const profile = {
    self_reported: [],
    interests: [],
    communication_style: [],
    values: [],
    observed_behaviors: [],
    personality_traits: [],
    third_party_opinions: [{
      text: "Надёжный партнёр по игре",
      by_user_id: "202",
      confidence: "unverified",
      source_message_ids: ["204"],
    }],
  };
  const calls = [];
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => {
              if (sql.includes("WITH participant_ids")) {
                return { results: [{
                  user_id: "101",
                  username: "alice",
                  first_name: "Alice",
                  last_name: null,
                  message_count: 4,
                  last_message_at: null,
                }] };
              }
              return { results: [{
                user_id: "202",
                username: "bob",
                first_name: "Bob",
                last_name: null,
              }] };
            },
            first: async () => ({
              profile,
              revision: 2,
              analyzed_through_message_id: "500",
              profile_updated_at: null,
            }),
          };
        },
      };
    },
  };
  const toolset = createChatAgentTools({ db, chatId: "-100123", currentMessageId: 501 });
  const result = await toolset.execute("get_chat_participant_profile", {
    participant: "alice",
    include_third_party_opinions: true,
  });

  assert.equal(calls.length, 3);
  assert.match(calls[2].sql, /blocked_users/u);
  assert.deepEqual(calls[2].params, [["202"]]);
  assert.deepEqual(result.third_party_opinions, [{
    text: "Надёжный партнёр по игре",
    author: "@bob",
    status: "unverified_opinion",
    source_message_count: 1,
    source_message_ids: ["204"],
  }]);
  assert.match(result.opinion_note, /непроверенные/u);
  assert.doesNotMatch(JSON.stringify(result), /by_user_id|user_id/iu);
});

test("participant memory lookup reports a participant with no saved profile without inventing facts", async () => {
  const toolset = createChatAgentTools({
    db: mockDatabase({
      allResult: {
        results: [{
          user_id: "101",
          username: "alice",
          first_name: "Alice",
          last_name: null,
          profile: null,
          revision: null,
          analyzed_through_message_id: null,
          profile_updated_at: null,
          message_count: 2,
          last_message_at: "2026-12-21T10:00:00.000Z",
        }],
      },
    }),
    chatId: "-100123",
    currentMessageId: 900,
  });
  const result = await toolset.execute("get_chat_participant_profile", { participant: "alice" });
  assert.equal(result.found, true);
  assert.equal(result.profile_available, false);
  assert.deepEqual(result.facts, {
    self_reported: [],
    interests: [],
    communication_style: [],
    values: [],
    observed_behaviors: [],
    personality_traits: [],
  });
});

test("participant profile lookup rejects too-short identity queries", async () => {
  const toolset = createChatAgentTools({
    db: mockDatabase(),
    chatId: "-100123",
    currentMessageId: 900,
  });
  await assert.rejects(
    toolset.execute("get_chat_participant_profile", { participant: "@" }),
    /не менее двух символов/u,
  );
});


test("pair interaction lookup returns direct reply counts and sourced examples without assigning a relationship label", async () => {
  const calls = [];
  const sampleRows = [
    {
      message_id: "11",
      message_date: "2026-12-20T10:00:00.000Z",
      text: "Боб, согласен с твоим предложением.",
      replier_user_id: "101",
      reply_to_message_id: "10",
      parent_message_id: "10",
      parent_message_date: "2026-12-20T09:59:00.000Z",
      parent_text: "Предлагаю изменить тактику.",
      parent_user_id: "102",
      replier_username: "alice",
      replier_first_name: "Alice",
      parent_username: "bob",
      parent_first_name: "Bob",
    },
    {
      message_id: "12",
      message_date: "2026-12-20T10:05:00.000Z",
      text: "Да, давай попробуем.",
      replier_user_id: "102",
      reply_to_message_id: "11",
      parent_message_id: "11",
      parent_message_date: "2026-12-20T10:00:00.000Z",
      parent_text: "Боб, согласен с твоим предложением.",
      parent_user_id: "101",
      replier_username: "bob",
      replier_first_name: "Bob",
      parent_username: "alice",
      parent_first_name: "Alice",
    },
  ];
  const activityRows = [{
    window_index: 1,
    period_start: "2026-11-01T10:00:00.000Z",
    period_end: "2026-12-01T10:00:00.000Z",
    journal_started_at: "2026-10-01T10:00:00.000Z",
    partial_window: false,
    total_direct_replies: 3,
    a_replied_to_b: 1,
    b_replied_to_a: 2,
  }];
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          calls.push({ sql, params });
          return {
            all: async () => {
              if (sql.includes("FROM participant_ids AS candidate")) {
                const search = params.at(-4);
                const participant = search === "alice"
                  ? { user_id: "101", username: "alice", first_name: "Alice", last_name: null, message_count: 20 }
                  : { user_id: "102", username: "bob", first_name: "Bob", last_name: null, message_count: 17 };
                return { results: [participant] };
              }
              if (sql.includes("FROM windows LEFT JOIN interactions")) return { results: activityRows };
              if (sql.includes("FROM ranked")) return { results: sampleRows };
              return { results: [] };
            },
            first: async () => {
              if (sql.includes("SELECT started_at::text AS started_at FROM participant_interaction_journal_state")) {
                return { started_at: "2026-10-01T10:00:00.000Z" };
              }
              return {
                total_direct_replies: 9,
                a_replied_to_b: 4,
                b_replied_to_a: 5,
              };
            },
          };
        },
      };
    },
  };
  const toolset = createChatAgentTools({ db, chatId: "-100123", currentMessageId: 100 });
  const definition = toolset.tools.find(item => item.name === "get_chat_pair_interactions");
  assert.ok(definition);
  assert.deepEqual(definition.parameters.required, ["participant_a", "participant_b"]);
  const result = await toolset.execute("get_chat_pair_interactions", {
    participant_a: "@alice",
    participant_b: "Bob",
  });

  assert.equal(result.found, true);
  assert.deepEqual(result.participants, {
    a: { name: "Alice", username: "@alice" },
    b: { name: "Bob", username: "@bob" },
  });
  assert.deepEqual(result.direct_reply_counts, {
    a_replied_to_b: 4,
    b_replied_to_a: 5,
    total: 9,
  });
  assert.equal(result.returned_examples, 2);
  assert.equal(result.journal_started_at, "2026-10-01T10:00:00.000Z");
  assert.deepEqual(result.activity_by_30_day_window, [{
    from: "2026-11-01T10:00:00.000Z",
    to: "2026-12-01T10:00:00.000Z",
    partial: false,
    a_replied_to_b: 1,
    b_replied_to_a: 2,
    total: 3,
  }]);
  assert.match(result.activity_note, /не считаются нулевыми/u);
  assert.equal(result.examples[0].direction, "a_replied_to_b");
  assert.equal(result.examples[0].message.message_id, "11");
  assert.equal(result.examples[0].replied_to.message_id, "10");
  assert.equal(result.examples[1].direction, "b_replied_to_a");
  assert.match(result.interpretation_note, /не доказывает/u);
  assert.match(result.scope, /прямые Telegram-ответы/u);
  assert.doesNotMatch(JSON.stringify(result), /user_id|101|102/u);
  assert.ok(calls.filter(call =>
    !call.sql.includes("SELECT started_at::text AS started_at FROM participant_interaction_journal_state")
  ).every(call => call.sql.includes("blocked_users")));
  assert.ok(calls.every(call => call.params.includes("-100123")));
  assert.equal(calls[2].params[1], 100);
  assert.ok(calls[5].sql.includes("generate_series(0, 5)"));
  assert.deepEqual(calls[5].params.slice(0, 5), ["-100123", "-100123", 100, "-100123", 100]);
});

test("pair interaction lookup refuses ambiguous identities and does not choose a participant", async () => {
  let queryCount = 0;
  const db = {
    prepare(sql) {
      return {
        bind(...params) {
          queryCount += 1;
          return {
            all: async () => ({
              results: [
                { user_id: "101", username: "alice_one", first_name: "Alice", last_name: "One", message_count: 10 },
                { user_id: "102", username: "alice_two", first_name: "Alice", last_name: "Two", message_count: 8 },
              ],
            }),
          };
        },
      };
    },
  };
  const toolset = createChatAgentTools({ db, chatId: "-100123", currentMessageId: 100 });
  const result = await toolset.execute("get_chat_pair_interactions", {
    participant_a: "Alice",
    participant_b: "Bob",
  });
  assert.equal(result.found, false);
  assert.equal(result.ambiguous, true);
  assert.equal(result.unresolved_participant, "participant_a");
  assert.equal(result.matches.length, 2);
  assert.equal(queryCount, 1, "do not resolve the second participant or query interactions until the first is disambiguated");
});


test("participant profile candidates include durable profiles after message retention and hide profiles newer than the current message", async () => {
  const profile = {
    self_reported: [],
    interests: [{ text: "Интересуется стратегическими играми", confidence: "high", basis: "self_reported", source_message_ids: ["12"] }],
    communication_style: [],
    values: [],
    observed_behaviors: [],
    personality_traits: [],
    third_party_opinions: [],
  };
  const db = mockDatabase({
    allResult: {
      results: [{
        user_id: "101",
        username: "retained_profile",
        first_name: "Retained",
        last_name: "Profile",
        message_count: 0,
        last_message_at: null,
      }],
    },
    firstResult: {
      profile,
      revision: 3,
      analyzed_through_message_id: "80",
      profile_updated_at: "2026-12-21T12:00:00.000Z",
    },
  });
  const toolset = createChatAgentTools({ db, chatId: "-100123", currentMessageId: 90 });
  const result = await toolset.execute("get_chat_participant_profile", {
    participant: "@retained_profile",
  });

  assert.equal(result.found, true);
  assert.equal(result.profile_available, true);
  assert.equal(result.participant.message_count, 0);
  assert.equal(result.participant.last_message_at, null);
  assert.match(result.note, /message ID/u);
  assert.match(db.calls[0].sql, /UNION/u);
  assert.match(db.calls[0].sql, /FROM participant_profiles WHERE chat_id = \?/u);
  assert.match(db.calls[0].sql, /LEFT JOIN messages AS m/u);
  assert.deepEqual(db.calls[0].params, [
    "-100123", 90, "-100123", 90,
    "-100123", 90, "-100123", 90, "-100123", 90,
    "retained_profile", "retained_profile", "retained_profile", "retained_profile",
  ]);
  assert.deepEqual(db.calls[1].params, ["-100123", "101", 90]);
  assert.match(db.calls[1].sql, /analyzed_through_message_id IS NULL OR analyzed_through_message_id < \?/u);
});


test("selected-topic source retrieval is pinned to catalog IDs after newer messages move the topic beyond the latest 100", async () => {
  const sourceIds = ["51321", "51322", "51323"];
  const db = mockDatabase({
    allResult: { results: [
      { message_id: "51321", message_date: "2026-12-23T14:00:00.000Z", text: "исходное обсуждение видеоигр", sender_type: "user", username: "tester" },
      { message_id: "51322", message_date: "2026-12-23T14:00:01.000Z", text: "ответ об игре", sender_type: "user", username: "tester" },
    ] },
  });
  const toolset = createChatAgentTools({
    db, chatId: "-1003730904025", currentMessageId: 51532,
    analysisJobId: "job-uuid", topicSourceIds: sourceIds,
  });
  const result = await toolset.execute("get_selected_topic_sources", {});
  assert.equal(result.source_count, 2);
  assert.deepEqual(result.messages.map(message => message.message_id), ["51321", "51322"]);
  assert.deepEqual(result.source_coverage, {
    requested_source_count: 3, available_source_count: 2,
    missing_source_count: 1, missing_source_ids: ["51323"], complete: false,
  });
  assert.match(db.calls[0].sql, /unnest\\(\\?::bigint\\[\\]\\)/);
  assert.match(db.calls[0].sql, /m\\.chat_id = \\?/);
  assert.doesNotMatch(db.calls[0].sql, /history_analysis_job_messages/);
  assert.deepEqual(db.calls[0].params, [sourceIds, "-1003730904025", 51532]);
});

test("selected-topic source coverage reports messages removed by retention", async () => {
  const db = mockDatabase({
    allResult: { results: [{ message_id: "51321" }] },
  });
  const toolset = createChatAgentTools({
    db, chatId: "-1003730904025", currentMessageId: 51532,
    analysisJobId: "job-uuid", topicSourceIds: ["51321", "51322"],
  });
  const result = await toolset.execute("search_selected_topic_messages", { queries: ["игра"] });
  assert.equal(result.source_coverage.complete, false);
  assert.equal(result.source_coverage.missing_source_count, 1);
  assert.deepEqual(result.source_coverage.missing_source_ids, ["51322"]);
});

test("selected-topic source ID normalization preserves valid numeric IDs and removes duplicates or invalid values", async () => {
  const db = mockDatabase({
    allResult: { results: [
      { message_id: "51321", text: "первое сообщение", sender_type: "user" },
      { message_id: "51322", text: "второе сообщение", sender_type: "user" },
    ] },
  });
  const toolset = createChatAgentTools({
    db,
    chatId: "-1003730904025",
    currentMessageId: 51572,
    analysisJobId: "job-uuid",
    topicSourceIds: ["51321", "51321", "invalid", "-1", "51322"],
  });

  const result = await toolset.execute("get_selected_topic_sources", {});

  assert.equal(result.source_count, 2);
  assert.equal(result.source_coverage.complete, true);
  assert.deepEqual(db.calls[0].params, [["51321", "51322"], "-1003730904025", 51572]);
});


test("Agent Lab can configure safe history-search and message-context tool limits", async () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
    topicSourceIds: ["101", "102"],
    toolSettings: {
      searchMaxQueries: 3,
      searchQueryMaxCharacters: 24,
      searchPerSideLimit: 4,
      searchResultLimit: 45,
      searchExcerptMaxCharacters: 240,
      batchContextMaxMessages: 20,
      batchContextMessageCharacters: 900,
      singleContextMaxCharacters: 3_000,
      adjacentContextMaxCharacters: 700,
      defaultBeforeContextMessages: 1,
      defaultAfterContextMessages: 4,
      selectedTopicSearchResultLimit: 25,
      selectedTopicSourceMessageCharacters: 1_200,
    },
  });

  const search = toolset.tools.find(item => item.name === "search_chat_messages");
  const batch = toolset.tools.find(item => item.name === "get_chat_message_contexts");
  const context = toolset.tools.find(item => item.name === "get_chat_message_context");
  const topicSearch = toolset.tools.find(item => item.name === "search_selected_topic_messages");

  assert.equal(search.parameters.properties.queries.maxItems, 3);
  assert.equal(search.parameters.properties.queries.items.maxLength, 24);
  assert.equal(search.parameters.properties.per_side_limit.maximum, 4);
  assert.equal(batch.parameters.properties.message_ids.maxItems, 20);
  assert.match(context.parameters.properties.before_count.description, /по умолчанию 1/u);
  assert.match(context.parameters.properties.after_count.description, /по умолчанию 4/u);
  assert.equal(topicSearch.parameters.properties.limit.maximum, 25);

  await toolset.execute("search_chat_messages", { queries: ["abcdefghijklmnopqrstuvwx-extra"] });
  assert.deepEqual(db.calls[0].params, [["abcdefghijklmnopqrstuvwx"], "-100123", 900, 45, 4, 4]);
});

test("Agent Lab can cap selected-topic source IDs before database retrieval", async () => {
  const db = mockDatabase({
    allResult: { results: [
      { message_id: "101", text: "первый источник", sender_type: "user" },
      { message_id: "102", text: "второй источник", sender_type: "user" },
    ] },
  });
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
    topicSourceIds: ["101", "102"],
    toolSettings: { selectedTopicSourceMaxMessages: 1 },
  });
  const result = await toolset.execute("get_selected_topic_sources", {});
  assert.deepEqual(db.calls[0].params, [["101"], "-100123", 900]);
  assert.equal(result.source_coverage.requested_source_count, 1);
});

test("selected-topic source cap marks the result incomplete even when excluded messages still exist", async () => {
  const db = {
    calls: [],
    prepare(sql) {
      return {
        bind(...params) {
          db.calls.push({ sql, params });
          const requestedIds = Array.isArray(params[0]) ? params[0].map(String) : [];
          const availableRows = [
            { message_id: "101", text: "первый источник", sender_type: "user" },
            { message_id: "102", text: "второй источник", sender_type: "user" },
          ];
          const rows = availableRows.filter(row => requestedIds.includes(row.message_id));
          return { all: async () => ({ results: rows }), first: async () => null };
        },
      };
    },
  };
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    analysisJobId: "job-uuid",
    topicSourceIds: ["101", "102"],
    toolSettings: { selectedTopicSourceMaxMessages: 1 },
  });
  const result = await toolset.execute("get_selected_topic_sources", {});
  assert.deepEqual(db.calls[0].params, [["101"], "-100123", 900]);
  assert.deepEqual(db.calls[1].params, [["101", "102"], "-100123", 900]);
  assert.equal(result.source_count, 1);
  assert.equal(result.source_coverage.requested_source_count, 2);
  assert.equal(result.source_coverage.available_source_count, 2);
  assert.equal(result.source_coverage.excluded_by_limit_count, 1);
  assert.deepEqual(result.source_coverage.excluded_by_limit_ids, ["102"]);
  assert.equal(result.source_coverage.complete, false);
});

test("Agent Lab tool settings remain within hard safety ceilings", async () => {
  const db = mockDatabase();
  const toolset = createChatAgentTools({
    db,
    chatId: "-100123",
    currentMessageId: 900,
    toolSettings: {
      searchMaxQueries: 99,
      searchPerSideLimit: 99,
      searchResultLimit: 999,
      batchContextMaxMessages: 999,
      singleContextMaxCharacters: 99_999,
    },
  });
  const search = toolset.tools.find(item => item.name === "search_chat_messages");
  const batch = toolset.tools.find(item => item.name === "get_chat_message_contexts");
  assert.equal(search.parameters.properties.queries.maxItems, 8);
  assert.equal(search.parameters.properties.per_side_limit.maximum, 5);
  assert.equal(batch.parameters.properties.message_ids.maxItems, 50);
  await assert.rejects(
    toolset.execute("get_chat_message_contexts", { message_ids: Array.from({length:51}, (_, i) => i + 1) }),
    /от одного до 50 идентификаторов/u,
  );
});
