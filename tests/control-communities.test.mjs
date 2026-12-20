import test from "node:test";
import assert from "node:assert/strict";
import { serializeAuthorizedCommunities } from "../api/control/communities.js";

test("community serialization preserves Telegram chat IDs as strings and returns safe counters", () => {
  const result = serializeAuthorizedCommunities([{
    chat_id: "-1001234567890123456",
    title: "MIB Test Group",
    chat_type: "supergroup",
    authorized_at: "2026-12-20T10:00:00.000Z",
    message_count: "10000",
    participant_count: "34",
    last_message_at: new Date("2026-12-20T11:30:00.000Z"),
  }]);

  assert.deepEqual(result, [{
    chatId: "-1001234567890123456",
    title: "MIB Test Group",
    chatType: "supergroup",
    authorizedAt: "2026-12-20T10:00:00.000Z",
    messageCount: "10000",
    participantCount: "34",
    lastMessageAt: "2026-12-20T11:30:00.000Z",
  }]);
});

test("community serialization uses safe empty defaults and ignores malformed identifiers", () => {
  const result = serializeAuthorizedCommunities([
    { chat_id: "-123", chat_type: "group", title: null, message_count: null, participant_count: "oops" },
    { chat_id: "not-a-chat-id", title: "Not a Telegram group" },
  ]);

  assert.deepEqual(result, [{
    chatId: "-123",
    title: "Сообщество без названия",
    chatType: "group",
    authorizedAt: "",
    messageCount: "0",
    participantCount: "0",
    lastMessageAt: null,
  }]);
});
