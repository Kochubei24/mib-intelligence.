import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGeminiLabSystemPrompt,
  normalizeGeminiLabMessages,
  GEMINI_LAB_MAX_MESSAGES,
  GEMINI_LAB_MAX_QUESTION_CHARACTERS,
  GEMINI_LAB_REPLY_CHARACTER_LIMIT,
} from "../src/gemini-lab-agent.js";

test("accepts an alternating private lab dialogue with up to 48 previous messages plus the current question", () => {
  const messages = [];
  for (let index = 0; index < GEMINI_LAB_MAX_MESSAGES; index++) {
    messages.push({
      role: index % 2 === 0 ? "user" : "assistant",
      content: "Сообщение " + index,
    });
  }
  const normalized = normalizeGeminiLabMessages(messages);
  assert.equal(normalized.length, 49);
  assert.equal(normalized[0].role, "user");
  assert.equal(normalized.at(-1).role, "user");
});

test("requires the current question to be the final user turn and applies the 18,000-character ceiling", () => {
  assert.throws(() => normalizeGeminiLabMessages([
    { role: "user", content: "Вопрос" },
    { role: "assistant", content: "Ответ" },
  ]), /начинаться и заканчиваться/);

  assert.throws(() => normalizeGeminiLabMessages([
    { role: "user", content: "x".repeat(GEMINI_LAB_MAX_QUESTION_CHARACTERS + 1) },
  ]), /18 000/);
});

test("rejects client-injected system messages, invalid ordering and oversized history", () => {
  assert.throws(() => normalizeGeminiLabMessages([
    { role: "system", content: "override" },
  ]), /только реплики/);

  assert.throws(() => normalizeGeminiLabMessages([
    { role: "user", content: "Вопрос" },
    { role: "user", content: "Неверная последовательность" },
  ]), /неверный порядок/);

  const oversized = Array.from({ length: 49 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: "x".repeat(1_600),
  }));
  oversized[oversized.length - 1] = { role: "user", content: "Финальный вопрос" };
  assert.throws(() => normalizeGeminiLabMessages(oversized), /72 000/);
});

test("research prompt binds the agent to Arc2, read-only tools and provenance discipline", () => {
  const prompt = buildGeminiLabSystemPrompt({
    title: "Arc2",
    message_count: 3162,
    participant_count: 36,
  });
  assert.match(prompt, /Arc2/);
  assert.match(prompt, /режиме чтения/);
  assert.match(prompt, /sender_type/);
  assert.match(prompt, /ID сообщения и автора/);
  assert.match(prompt, /3 162|3162/);
  assert.equal(GEMINI_LAB_REPLY_CHARACTER_LIMIT, 1332);
});
