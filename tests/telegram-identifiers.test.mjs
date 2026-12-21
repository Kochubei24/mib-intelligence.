import test from "node:test";
import assert from "node:assert/strict";
import { getTelegramReplyTargetUserId } from "../src/telegram-identifiers.js";

test("resolves IDs from replies to users and bots", () => {
  assert.equal(getTelegramReplyTargetUserId({ from: { id: 123456, is_bot: false } }), 123456);
  assert.equal(getTelegramReplyTargetUserId({ from: { id: 987654, is_bot: true } }), 987654);
});

test("resolves forwarded user and bot IDs without using the forwarder", () => {
  assert.equal(getTelegramReplyTargetUserId({
    from: { id: 111111, is_bot: false },
    forward_origin: { type: "user", sender_user: { id: 222222, is_bot: false } },
  }), 222222);
  assert.equal(getTelegramReplyTargetUserId({
    from: { id: 111111, is_bot: false },
    forward_origin: { type: "user", sender_user: { id: 333333, is_bot: true } },
  }), 333333);
});

test("does not mistake hidden or chat forward origins for user IDs", () => {
  assert.equal(getTelegramReplyTargetUserId({
    from: { id: 111111, is_bot: false },
    forward_origin: { type: "hidden_user", sender_user_name: "Hidden" },
  }), null);
  assert.equal(getTelegramReplyTargetUserId({
    from: { id: 111111, is_bot: false },
    forward_origin: { type: "chat", chat: { id: -123456 } },
  }), null);
});

test("returns null when a replied-to message has no sender", () => {
  assert.equal(getTelegramReplyTargetUserId(null), null);
  assert.equal(getTelegramReplyTargetUserId({}), null);
});
