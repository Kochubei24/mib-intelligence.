import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizePeopleChatId,
  normalizePeopleSearch,
  normalizePeopleUserId,
  serializeParticipantDirectory,
  serializeProfileEvidence,
} from "../api/control/people.js";

test("participant directory serializes identifiers as strings and preserves safe profile metadata", () => {
  const result = serializeParticipantDirectory([{
    user_id: "987654321012345678",
    username: "example_user",
    first_name: "Алексей",
    last_name: "Тестовый",
    message_count: "125",
    last_message_at: new Date("2026-12-20T11:30:00.000Z"),
    profile_revision: 4,
    profile_updated_at: new Date("2026-12-20T12:00:00.000Z"),
    has_profile: true,
  }]);

  assert.deepEqual(result, [{
    userId: "987654321012345678",
    username: "example_user",
    firstName: "Алексей",
    lastName: "Тестовый",
    displayName: "Алексей Тестовый",
    messageCount: "125",
    lastMessageAt: "2026-12-20T11:30:00.000Z",
    profileRevision: 4,
    profileUpdatedAt: "2026-12-20T12:00:00.000Z",
    hasProfile: true,
  }]);
});

test("participant directory ignores malformed IDs and normalizes absent profile data", () => {
  const result = serializeParticipantDirectory([
    { user_id: "nope", message_count: "2" },
    { user_id: "12345", username: "@guest", message_count: "bad", has_profile: "true" },
  ]);

  assert.deepEqual(result, [{
    userId: "12345",
    username: "guest",
    firstName: "",
    lastName: "",
    displayName: "@guest",
    messageCount: "0",
    lastMessageAt: null,
    profileRevision: 0,
    profileUpdatedAt: null,
    hasProfile: false,
  }]);
});

test("participants with persistent profiles remain visible after retained messages are removed", () => {
  const result = serializeParticipantDirectory([{
    user_id: "999999",
    username: "longtime_member",
    message_count: "0",
    last_message_at: null,
    profile_revision: 7,
    profile_updated_at: "2026-12-19T12:00:00.000Z",
    has_profile: true,
  }]);

  assert.equal(result.length, 1);
  assert.equal(result[0].messageCount, "0");
  assert.equal(result[0].lastMessageAt, null);
  assert.equal(result[0].hasProfile, true);
  assert.equal(result[0].profileRevision, 7);
});

test("community and participant identifiers are constrained to signed PostgreSQL BIGINT range", () => {
  assert.equal(normalizePeopleChatId("-1001234567890"), "-1001234567890");
  assert.equal(normalizePeopleChatId("123"), null);
  assert.equal(normalizePeopleChatId("-9223372036854775809"), null);
  assert.equal(normalizePeopleUserId("1234567890123456789"), "1234567890123456789");
  assert.equal(normalizePeopleUserId("-123"), null);
  assert.equal(normalizePeopleUserId("9223372036854775808"), null);
});

test("participant search removes control characters and enforces its maximum length", () => {
  assert.equal(normalizePeopleSearch("  @user\nname  "), "user name");
  assert.equal(normalizePeopleSearch("x".repeat(100)), "x".repeat(80));
  assert.equal(normalizePeopleSearch(null), "");
});

test("profile evidence is limited to safe message snippets and stable message IDs", () => {
  const result = serializeProfileEvidence([
    {
      message_id: "555",
      message_date: "2026-12-20T10:00:00.000Z",
      text: "  Пример   сообщения  ",
      sender_type: "user",
      user_id: "123",
      username: "member",
    },
    { message_id: "bad", text: "ignored" },
    {
      message_id: "556",
      message_date: "2026-12-20T10:01:00.000Z",
      text: "Ответ MIB",
      sender_type: "bot",
    },
  ]);

  assert.deepEqual(result["555"], {
    messageId: "555",
    date: "2026-12-20T10:00:00.000Z",
    text: "Пример сообщения",
    authorId: "123",
    authorName: "@member",
    senderType: "user",
  });
  assert.equal(result["556"].authorName, "MIB");
  assert.equal(result.bad, undefined);
  assert.equal(
    result["557"],
    undefined,
  );
});
