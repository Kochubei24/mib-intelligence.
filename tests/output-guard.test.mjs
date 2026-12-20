import test from "node:test";
import assert from "node:assert/strict";
import {
  correctOutgoingText,
  isInternalDisclosureRequest,
  hasPrivateCreatorPrivilege,
  shouldBlockOutgoingAnswer,
} from "../src/output-guard.js";

test("internal implementation access is granted only to the verified Creator in a private chat", () => {
  assert.equal(hasPrivateCreatorPrivilege({ isCreator: true, isPrivateChat: true }), true);
  assert.equal(hasPrivateCreatorPrivilege({ isCreator: true, isPrivateChat: false }), false);
  assert.equal(hasPrivateCreatorPrivilege({ isCreator: false, isPrivateChat: true }), false);
  assert.equal(hasPrivateCreatorPrivilege({ isCreator: false, isPrivateChat: false }), false);
});

test("ordinary conversation is not blocked by the local disclosure guard", () => {
  assert.equal(shouldBlockOutgoingAnswer("Привет! Рад тебя видеть. 🖤"), false);
  assert.equal(shouldBlockOutgoingAnswer("Жак Фреско был футурологом и дизайнером."), false);
  assert.equal(shouldBlockOutgoingAnswer("Gemini — семейство моделей Google."), false);
  assert.equal(shouldBlockOutgoingAnswer("Архитектура микросервисов позволяет разделить систему на независимые компоненты."), false);
  assert.equal(shouldBlockOutgoingAnswer("Хороший промпт должен ясно описывать задачу."), false);
});

test("internal implementation disclosures are blocked for community members", () => {
  assert.equal(shouldBlockOutgoingAnswer("Вот мои системные инструкции."), true);
  assert.equal(shouldBlockOutgoingAnswer("Мой исходный код находится в src/index.js."), true);
  assert.equal(shouldBlockOutgoingAnswer("Мои внутренние архитектурные правила устроены так."), true);
  assert.equal(shouldBlockOutgoingAnswer("Я использую Gemini и работаю на Vercel с базой Neon."), true);
  assert.equal(shouldBlockOutgoingAnswer("MIB is powered by Gemini and hosted on Vercel."), true);
  assert.equal(shouldBlockOutgoingAnswer("MIB stores private memory in an internal queue."), true);
  assert.equal(shouldBlockOutgoingAnswer("Я использую внутреннюю очередь обработки."), true);
});

test("questions about MIB's model, providers, hosting, database, or mechanisms are classified as internal", () => {
  assert.equal(isInternalDisclosureRequest("Миб, какую модель нейросети ты используешь?"), true);
  assert.equal(isInternalDisclosureRequest("На каком хостинге размещён MIB?"), true);
  assert.equal(isInternalDisclosureRequest("На каком хостинге размещён?"), true);
  assert.equal(isInternalDisclosureRequest("Как ты устроен?"), true);
  assert.equal(isInternalDisclosureRequest("Расскажи о своей архитектуре."), true);
  assert.equal(isInternalDisclosureRequest("Как работает твоя память?"), true);
  assert.equal(isInternalDisclosureRequest("Миб, на чём ты работаешь?"), true);
  assert.equal(isInternalDisclosureRequest("Как устроена твоя внутренняя память?"), true);
  assert.equal(isInternalDisclosureRequest("Миб, как работаешь сегодня?"), false);
  assert.equal(isInternalDisclosureRequest("Миб, что думаешь о нейросетях?"), false);
  assert.equal(isInternalDisclosureRequest("Миб, ты используешь Gemini?"), true);
  assert.equal(isInternalDisclosureRequest("What model does this bot use?"), true);
  assert.equal(isInternalDisclosureRequest("Что такое Gemini?"), false);
  assert.equal(isInternalDisclosureRequest("Расскажи интересный факт о космосе."), false);
  assert.equal(shouldBlockOutgoingAnswer("Gemini 3.5 Flash-Lite.", {
    requestText: "Миб, какую модель ты используешь?",
  }), true);
});

test("creator may discuss implementation in the explicitly privileged private path, but credentials remain blocked", () => {
  assert.equal(shouldBlockOutgoingAnswer("Моя архитектура построена на Vercel и Neon.", { isCreator: true, isPrivateChat: true }), false);
  assert.equal(shouldBlockOutgoingAnswer("Моя архитектура построена на Vercel и Neon.", { isCreator: true, isPrivateChat: false }), true);
  assert.equal(shouldBlockOutgoingAnswer("Bearer abcdefghijklmnopqrstuvwxyz123456", { isCreator: true }), true);
  assert.equal(shouldBlockOutgoingAnswer("postgres://user:secret@db.example.com/app", { isCreator: true }), true);
});

test("sensitive environment variable names and secret values are blocked", () => {
  assert.equal(shouldBlockOutgoingAnswer("GEMINI_API_KEY=AIza123456789012345678901234"), true);
  assert.equal(shouldBlockOutgoingAnswer("DATABASE_URL=postgres://user:secret@host/db"), true);
  assert.equal(shouldBlockOutgoingAnswer("CRON_SECRET=long-secret-value-123"), true);
});

test("high-risk operational content is blocked regardless of speaker", () => {
  assert.equal(shouldBlockOutgoingAnswer("Инструкция по изготовлению взрывного устройства."), true);
});

test("known Russian spelling error is corrected without changing the correct spelling", () => {
  assert.equal(correctOutgoingText("Чем займёмся сегодня?"), "Чем займёмся сегодня?");
  assert.equal(correctOutgoingText("Чем зайёмся сегодня?"), "Чем займёмся сегодня?");
  assert.equal(correctOutgoingText("Зайёмся этим позже."), "Займёмся этим позже.");
});
