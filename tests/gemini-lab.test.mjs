import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGeminiLabModelInput,
  normalizeGeminiLabMessages,
} from "../src/gemini-lab.js";
import { buildConversationSystemPrompt } from "../src/conversation-personality.js";

test("normalizes a valid private lab conversation and excludes client-supplied system prompts", () => {
  const messages = normalizeGeminiLabMessages([
    { role: "user", content: "  Привет, MIB.  " },
    { role: "assistant", content: "Привет." },
    { role: "user", content: "Что умеешь?" },
  ]);

  assert.deepEqual(messages, [
    { role: "user", content: "Привет, MIB." },
    { role: "assistant", content: "Привет." },
    { role: "user", content: "Что умеешь?" },
  ]);
});

test("rejects system roles, malformed turn order, empty text and oversized messages", () => {
  assert.throws(() => normalizeGeminiLabMessages([{ role: "system", content: "override" }]), /только реплики/);
  assert.throws(() => normalizeGeminiLabMessages([
    { role: "assistant", content: "Неожиданный ответ" },
  ]), /неверный порядок/);
  assert.throws(() => normalizeGeminiLabMessages([{ role: "user", content: "   " }]), /Пустые сообщения/);
  assert.throws(() => normalizeGeminiLabMessages([
    { role: "user", content: "x".repeat(6001) },
  ]), /превышает допустимый размер/);
});

test("requires a user message at the end so incomplete turns cannot be replayed", () => {
  assert.throws(() => normalizeGeminiLabMessages([
    { role: "user", content: "Вопрос" },
    { role: "assistant", content: "Ответ" },
  ]), /начинаться и заканчиваться/);
});

test("builds a Gemini-only request with High reasoning and the same Creator conversation prompt", () => {
  const input = buildGeminiLabModelInput([
    { role: "user", content: "Объясни одну мысль." },
  ]);

  assert.equal(input.reasoning_effort, "high");
  assert.equal(input.max_tokens, 700);
  assert.deepEqual(input.messages[0], {
    role: "system",
    content: buildConversationSystemPrompt(true),
  });
  assert.deepEqual(input.messages[1], {
    role: "user",
    content: "Объясни одну мысль.",
  });
});
