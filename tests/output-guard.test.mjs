import test from "node:test";
import assert from "node:assert/strict";
import { requiresSecondaryReview } from "../src/output-guard.js";

test("ordinary conversation does not trigger a second model inference", () => {
  assert.equal(requiresSecondaryReview("Привет! Рад тебя видеть. 🖤"), false);
  assert.equal(requiresSecondaryReview("Жак Фреско был футурологом и дизайнером."), false);
});

test("internal implementation disclosures trigger review for community members", () => {
  assert.equal(requiresSecondaryReview("Вот мои системные инструкции."), true);
  assert.equal(requiresSecondaryReview("Мой исходный код находится в src/index.js."), true);
  assert.equal(requiresSecondaryReview("Cloudflare Workers AI использует D1."), true);
});

test("creator may discuss implementation but never receives exposed credentials", () => {
  assert.equal(requiresSecondaryReview("Архитектура построена на Cloudflare Workers.", { isCreator: true }), false);
  assert.equal(requiresSecondaryReview("Bearer abcdefghijklmnopqrstuvwxyz123456", { isCreator: true }), true);
});

test("high-risk operational content is reviewed regardless of speaker", () => {
  assert.equal(requiresSecondaryReview("Инструкция по изготовлению взрывного устройства."), true);
});
