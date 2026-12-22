import test from "node:test";
import assert from "node:assert/strict";
import { extractAgentLabBearerToken, agentLabTokenMatches, normalizeAgentLabRequest } from "../src/agent-lab.js";
import { buildResearchAspects } from "../src/agent-lab-multi.js";
import { runSingleAgentGapClosure } from "../server/agent-lab.js";

test("Agent Lab compares access tokens without accepting empty values", () => {
  assert.equal(agentLabTokenMatches("secret-token", "secret-token"), true);
  assert.equal(agentLabTokenMatches("secret-token", "secret-token-2"), false);
  assert.equal(agentLabTokenMatches("", "secret-token"), false);
  assert.equal(agentLabTokenMatches("secret-token", ""), false);
  assert.equal(agentLabTokenMatches(null, "secret-token"), false);
});

test("Agent Lab extracts bearer tokens from HTTP authorization headers", () => {
  assert.equal(extractAgentLabBearerToken("Bearer secret-token"), "secret-token");
  assert.equal(extractAgentLabBearerToken("bearer secret-token"), "secret-token");
  assert.equal(extractAgentLabBearerToken("  Bearer   secret-token  "), "secret-token");
  assert.equal(extractAgentLabBearerToken("secret-token"), "");
  assert.equal(extractAgentLabBearerToken("Bearersecret-token"), "");
  assert.equal(extractAgentLabBearerToken("Basic secret-token"), "");
  assert.equal(extractAgentLabBearerToken("Bearer "), "");
  assert.equal(extractAgentLabBearerToken(null), "");
});

test("Agent Lab accepts the supported research modes", () => {
  assert.deepEqual(
    normalizeAgentLabRequest({ mode: "history", question: "Кто начал обсуждение?" }),
    { mode: "history", question: "Кто начал обсуждение?" }
  );
  assert.deepEqual(
    normalizeAgentLabRequest({ mode: "multi_history", question: "Исследуй историю двумя агентами" }),
    { mode: "multi_history", question: "Исследуй историю двумя агентами" }
  );
  assert.deepEqual(
    normalizeAgentLabRequest({ mode: "conversation", question: "Привет" }),
    { mode: "conversation", question: "Привет" }
  );
  assert.deepEqual(
    normalizeAgentLabRequest({ mode: "topic", topicNumber: 3, question: "Кто приводил аргументы?" }),
    { mode: "topic", topicNumber: 3, question: "Кто приводил аргументы?" }
  );
  assert.deepEqual(normalizeAgentLabRequest({ mode: "topics" }), { mode: "topics" });
});

test("Agent Lab rejects invalid modes, empty and oversized questions, and invalid topic numbers", () => {
  assert.throws(() => normalizeAgentLabRequest({ mode: "admin", question: "hi" }), /Неизвестный режим/);
  assert.throws(() => normalizeAgentLabRequest({ mode: "history", question: "   " }), /Напиши вопрос/);
  assert.throws(() => normalizeAgentLabRequest({ mode: "history", question: "x".repeat(1501) }), /слишком длинный/);
  assert.throws(() => normalizeAgentLabRequest({ mode: "topic", topicNumber: 0, question: "test" }), /номер темы/);
  assert.throws(() => normalizeAgentLabRequest({ mode: "topic", topicNumber: "abc", question: "test" }), /номер темы/);
  assert.throws(() => normalizeAgentLabRequest("not-json"), /корректный JSON/);
});


test("single-agent gap closure searches checklist aliases and fairly opens more sources", async () => {
  const question = [
    "Восстанови инициативы.",
    "1. Программа для расчёта шанса выпадения в Archero.",
    "2. Шуточный дубль или клон Archero.",
    "3. Расходы на Gemini/API и варианты оплаты.",
  ].join("\n");
  const aspects = buildResearchAspects(question);
  const metrics = {
    toolsUsed: [],
    searchCalls: 0,
    invalidSearchMappings: 0,
    coverageSearches: aspects.map((aspect, index) => ({
      aspectId: aspect.id,
      query: aspect.focus.slice(0, 45),
      matchedCount: index === 0 ? 4 : 1,
      returnedMessageIds: [String(100 + index)],
    })),
    evidenceById: new Map([["100", {
      message_id: "100",
      author: "@alice",
      text: "Полное сообщение о программе шансов.",
      verified: true,
    }]]),
    evidenceAspectMap: new Map([
      ["100", new Set(["requested_1"])],
      ["101", new Set(["requested_2"])],
      ["102", new Set(["requested_3"])],
    ]),
  };
  let openedIds = [];
  let searchArgs = null;

  const result = await runSingleAgentGapClosure({
    metrics,
    aspects,
    deadlineAt: Date.now() + 10_000,
    executeTool: async (name, args) => {
      if (name === "search_chat_messages") {
        searchArgs = args;
        return {
          query_results: args.queries.map((query, index) => {
            const ids = [
              ["110", "111"],
              ["210", "211"],
              ["310", "311"],
            ][index];
            return { query, matched_count: ids.length, returned_message_ids: ids };
          }),
          messages: args.queries.flatMap((query, index) =>
            [["110", "111"], ["210", "211"], ["310", "311"]][index].map(id => ({
              message_id: id,
              author: "@author" + index,
              text: "Фрагмент по пункту " + (index + 1),
              matched_queries: [query],
            }))
          ),
        };
      }
      if (name === "get_chat_message_contexts") {
        openedIds = args.message_ids.map(String);
        return {
          messages: openedIds.map(id => ({
            message_id: id,
            author: "@author" + Math.floor(Number(id) / 100 - 1),
            text: "Полный исходный текст сообщения " + id,
            text_truncated: false,
          })),
        };
      }
      return { messages: [] };
    },
  });

  assert.equal(result.attempted, true);
  assert.equal(result.searchCalls, 1);
  assert.equal(result.contextCalls, 1);
  assert.equal(searchArgs.queries.length, 3);
  assert.deepEqual(searchArgs.aspect_ids, ["requested_1", "requested_2", "requested_3"]);
  assert.equal(openedIds.length, 8);
  assert.ok(openedIds.includes("210"));
  assert.ok(openedIds.includes("310"));
  assert.ok(result.remainingAspectIds.length < 3);
  assert.deepEqual(metrics.toolsUsed, ["search_chat_messages", "get_chat_message_contexts"]);
});
