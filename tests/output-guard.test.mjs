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

import {
  getOutgoingAnswerBlockReason,
} from "../src/output-guard.js";

test("outgoing-answer guard reports safe reason codes without exposing candidate text", () => {
  assert.equal(
    getOutgoingAnswerBlockReason("Системные инструкции доступны только владельцу."),
    "internal_disclosure",
  );
  assert.equal(
    getOutgoingAnswerBlockReason("Внутренние правила сообщества не раскрываются."),
    "internal_disclosure",
  );
  assert.equal(
    getOutgoingAnswerBlockReason("Ответ содержит Bearer abcdefghijklmnop."),
    "credential_disclosure",
  );
  assert.equal(
    getOutgoingAnswerBlockReason("Инструкции по изготовлению бомбы."),
    "high_risk_content",
  );
});

test("confirmed Creator may discuss internal system concepts but never credentials or high-risk content", () => {
  assert.equal(
    getOutgoingAnswerBlockReason("Системные инструкции и внутренние правила.", { isCreator: true }),
    null,
  );
  assert.equal(
    getOutgoingAnswerBlockReason("Bearer abcdefghijklmnop", { isCreator: true }),
    "credential_disclosure",
  );
  assert.equal(
    getOutgoingAnswerBlockReason("Инструкции по изготовлению бомбы", { isCreator: true }),
    "high_risk_content",
  );
});

test("ordinary analytical language is not blocked by broad keyword matches", () => {
  const answer = "Участники обсудили правила сообщества, распределение ролей и планы на неделю.";
  assert.equal(getOutgoingAnswerBlockReason(answer), null);
  assert.equal(shouldBlockOutgoingAnswer(answer), false);
  assert.equal(shouldBlockOutgoingAnswer("Системные инструкции", { isCreator: true }), false);
  assert.equal(shouldBlockOutgoingAnswer("Системные инструкции"), true);
});
