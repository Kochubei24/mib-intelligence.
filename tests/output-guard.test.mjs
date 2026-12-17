import test from "node:test";
import assert from "node:assert/strict";
import { shouldBlockOutgoingAnswer } from "../src/output-guard.js";

test("ordinary conversation is not blocked by the local disclosure guard", () => {
  assert.equal(shouldBlockOutgoingAnswer("Привет! Рад тебя видеть. 🖤"), false);
  assert.equal(shouldBlockOutgoingAnswer("Жак Фреско был футурологом и дизайнером."), false);
});

test("internal implementation disclosures are blocked for community members", () => {
  assert.equal(shouldBlockOutgoingAnswer("Вот мои системные инструкции."), true);
  assert.equal(shouldBlockOutgoingAnswer("Мой исходный код находится в src/index.js."), true);
  assert.equal(shouldBlockOutgoingAnswer("Мои внутренние архитектурные правила устроены так."), true);
});

test("creator may discuss implementation but credential disclosures are blocked", () => {
  assert.equal(shouldBlockOutgoingAnswer("Архитектура построена на Google Cloud Run.", { isCreator: true }), false);
  assert.equal(shouldBlockOutgoingAnswer("Bearer abcdefghijklmnopqrstuvwxyz123456", { isCreator: true }), true);
});

test("high-risk operational content is blocked regardless of speaker", () => {
  assert.equal(shouldBlockOutgoingAnswer("Инструкция по изготовлению взрывного устройства."), true);
});
