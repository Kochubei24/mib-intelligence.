import test from "node:test";
import assert from "node:assert/strict";
import {
  extractAddressedQuestion,
  isNewTelegramMessageUpdate,
  isTelegramBotCommand,
  parseCommand,
  shouldIgnoreCommunitySlashCommand,
} from "../src/index.js";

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


test("Telegram bot_command entity is recognized only at the start of message text or caption", () => {
  assert.equal(isTelegramBotCommand({
    text: "/summary",
    entities: [{ type: "bot_command", offset: 0, length: 8 }],
  }), true);
  assert.equal(isTelegramBotCommand({
    caption: "/stats",
    caption_entities: [{ type: "bot_command", offset: 0, length: 6 }],
  }), true);
  assert.equal(isTelegramBotCommand({
    text: "Run /summary later",
    entities: [{ type: "bot_command", offset: 4, length: 8 }],
  }), false);
  assert.equal(isTelegramBotCommand({ text: "/summary" }), false);
  assert.equal(isTelegramBotCommand({
    text: "/summary",
    entities: [{ type: "mention", offset: 0, length: 8 }],
  }), false);
});

test("community slash-command switch filters Telegram commands but preserves natural addressing", () => {
  const commandMessage = {
    text: "/summary",
    entities: [{ type: "bot_command", offset: 0, length: 8 }],
  };
  assert.equal(shouldIgnoreCommunitySlashCommand(commandMessage, { name: "summary" }, false), true);
  assert.equal(shouldIgnoreCommunitySlashCommand(commandMessage, { name: "summary" }, true), false);
  assert.equal(shouldIgnoreCommunitySlashCommand({ text: "Миб, статистика сообщений" }, null, false), false);
  assert.equal(shouldIgnoreCommunitySlashCommand({ text: "/summary" }, { name: "summary" }, false), false);
});

test("Creator administrative group commands remain independent of the community slash-command switch", () => {
  for (const name of ["authorize", "revoke", "id"]) {
    const message = {
      text: "/" + name,
      entities: [{ type: "bot_command", offset: 0, length: name.length + 1 }],
    };
    assert.equal(shouldIgnoreCommunitySlashCommand(message, { name }, false), false);
  }
});

test("unknown Telegram bot commands are also ignored when community commands are disabled", () => {
  assert.equal(shouldIgnoreCommunitySlashCommand({
    text: "/other_bot_command",
    entities: [{ type: "bot_command", offset: 0, length: 18 }],
  }, null, false), true);
});
