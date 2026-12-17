import test from "node:test";
import assert from "node:assert/strict";
import { extractAddressedQuestion } from "../src/index.js";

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
