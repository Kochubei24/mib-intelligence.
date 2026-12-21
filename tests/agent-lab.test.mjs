import test from "node:test";
import assert from "node:assert/strict";
import { extractAgentLabBearerToken, agentLabTokenMatches, normalizeAgentLabRequest } from "../src/agent-lab.js";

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
