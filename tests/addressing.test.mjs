import test from "node:test";
import assert from "node:assert/strict";
import { extractAddressedQuestion, isNewTelegramMessageUpdate, parseCommand } from "../src/index.js";

test("every ordinary text message in a private chat is addressed to MIB", () => {
  assert.equal(
    extractAddressedQuestion({ text: "Проверим как быстро ты отвечаешь" }, { isPrivate: true }),
    "Проверим как быстро ты отвечаешь",
  );
});

test("group messages still require a MIB mention or a direct reply", () => {
  assert.equal(
    extractAddressedQuestion({ text: "Проверим как быстро ты отвечаешь" }),
    null,
  );
  assert.equal(
    extractAddressedQuestion({ text: "Миб, проверим как быстро ты отвечаешь" }),
    "проверим как быстро ты отвечаешь",
  );
});

test("a direct reply to MIB is addressed in a group", () => {
  assert.equal(
    extractAddressedQuestion({
      text: "Продолжим",
      reply_to_message: { from: { is_bot: true } },
    }),
    "Продолжим",
  );
});


test("Gemini status command is recognized, including bot-addressed form", () => {
  assert.deepEqual(parseCommand("/gemini_status"), { name: "gemini_status", args: "" });
  assert.deepEqual(parseCommand("/gemini_status@mib_bot"), { name: "gemini_status", args: "" });
});


test("creator blocklist commands are recognized with Telegram IDs", () => {
  assert.deepEqual(parseCommand("/block 123456789"), { name: "block", args: "123456789" });
  assert.deepEqual(parseCommand("/unblock 123456789"), { name: "unblock", args: "123456789" });
  assert.deepEqual(parseCommand("/blocked"), { name: "blocked", args: "" });
});

test("Z.ai status command is not exposed in the Gemini-only v1 command set", () => {
  assert.equal(parseCommand("/zai_status"), null);
  assert.equal(parseCommand("/zai_status@mib_bot"), null);
  assert.deepEqual(parseCommand("/gemini_status"), { name: "gemini_status", args: "" });
});


test("creator ID lookup command is recognized with and without an argument", () => {
  assert.deepEqual(parseCommand("/id"), { name: "id", args: "" });
  assert.deepEqual(parseCommand("/id @username"), { name: "id", args: "@username" });
  assert.deepEqual(parseCommand("/id https://t.me/username"), {
    name: "id",
    args: "https://t.me/username",
  });
});

test("only new Telegram messages can trigger requests", () => {
  assert.equal(isNewTelegramMessageUpdate({ message: { text: "Миб, привет" } }), true);
  assert.equal(isNewTelegramMessageUpdate({ edited_message: { text: "Миб, новый вопрос" } }), false);
  assert.equal(isNewTelegramMessageUpdate({ edited_message: { text: "/ask новый вопрос" } }), false);
  assert.equal(isNewTelegramMessageUpdate({ callback_query: { id: "callback-1" } }), false);
});
