import test from "node:test";
import assert from "node:assert/strict";
import {
  escapeTelegramHtml,
  isValidControlRequestId,
  normalizeControlChatId,
  normalizeManualMessage,
  normalizeReplyToMessageId,
  readBody,
  serializeAuthorizedCommunities,
} from "../handlers/api/control/communities.js";

test("community serialization preserves Telegram chat IDs and exposes response pause state", () => {
  const result = serializeAuthorizedCommunities([{
    chat_id: "-1001234567890123456",
    title: "MIB Test Group",
    chat_type: "supergroup",
    authorized_at: "2026-12-20T10:00:00.000Z",
    responses_paused: true,
    slash_commands_enabled: true,
    message_count: "10000",
    participant_count: "34",
    last_message_at: new Date("2026-12-20T11:30:00.000Z"),
  }]);

  assert.deepEqual(result, [{
    chatId: "-1001234567890123456",
    title: "MIB Test Group",
    chatType: "supergroup",
    authorizedAt: "2026-12-20T10:00:00.000Z",
    responsesPaused: true,
    slashCommandsEnabled: true,
    messageCount: "10000",
    participantCount: "34",
    lastMessageAt: "2026-12-20T11:30:00.000Z",
  }]);
});

test("community serialization uses safe defaults and ignores malformed identifiers", () => {
  const result = serializeAuthorizedCommunities([
    { chat_id: "-123", chat_type: "group", title: null, message_count: null, participant_count: "oops" },
    { chat_id: "not-a-chat-id", title: "Not a Telegram group" },
  ]);

  assert.deepEqual(result, [{
    chatId: "-123",
    title: "Сообщество без названия",
    chatType: "group",
    authorizedAt: "",
    responsesPaused: false,
    slashCommandsEnabled: false,
    messageCount: "0",
    participantCount: "0",
    lastMessageAt: null,
  }]);
});

test("community pause defaults to false and only accepts explicit true", () => {
  const [paused, active] = serializeAuthorizedCommunities([
    { chat_id: "-1001", chat_type: "supergroup", responses_paused: true },
    { chat_id: "-1002", chat_type: "group", responses_paused: "true" },
  ]);
  assert.equal(paused.responsesPaused, true);
  assert.equal(active.responsesPaused, false);
});

test("slash-command setting uses strict boolean values and defaults to disabled", () => {
  const [enabled, disabled, defaulted] = serializeAuthorizedCommunities([
    { chat_id: "-2001", chat_type: "supergroup", slash_commands_enabled: true },
    { chat_id: "-2002", chat_type: "group", slash_commands_enabled: false },
    { chat_id: "-2003", chat_type: "group", slash_commands_enabled: "true" },
  ]);
  assert.equal(enabled.slashCommandsEnabled, true);
  assert.equal(disabled.slashCommandsEnabled, false);
  assert.equal(defaulted.slashCommandsEnabled, false);
});

test("manual message chat IDs are negative signed 64-bit integers", () => {
  assert.equal(normalizeControlChatId("-1001234567890"), "-1001234567890");
  assert.equal(normalizeControlChatId("-000123"), "-123");
  assert.equal(normalizeControlChatId("123"), null);
  assert.equal(normalizeControlChatId("-0"), null);
  assert.equal(normalizeControlChatId("abc"), null);
  assert.equal(normalizeControlChatId("-9223372036854775809"), null);
});

test("manual message normalization trims whitespace and rejects empty, oversized or control text", () => {
  assert.equal(normalizeManualMessage("  hello\r\nworld  "), "hello\nworld");
  assert.equal(normalizeManualMessage("   "), null);
  assert.equal(normalizeManualMessage("bad\u0000text"), null);
  assert.equal(normalizeManualMessage("x".repeat(3501)), null);
  assert.equal(normalizeManualMessage("😀".repeat(1750)), "😀".repeat(1750));
  assert.equal(normalizeManualMessage("😀".repeat(1751)), null);
});

test("reply-to message IDs accept only positive Telegram message IDs", () => {
  assert.equal(normalizeReplyToMessageId("123"), "123");
  assert.equal(normalizeReplyToMessageId(123), "123");
  assert.equal(normalizeReplyToMessageId("000123"), "000123");
  assert.equal(normalizeReplyToMessageId("2147483647"), "2147483647");
  assert.equal(normalizeReplyToMessageId("2147483648"), null);
  assert.equal(normalizeReplyToMessageId(null), null);
  assert.equal(normalizeReplyToMessageId(""), null);
  assert.equal(normalizeReplyToMessageId("0"), null);
  assert.equal(normalizeReplyToMessageId("-1"), null);
  assert.equal(normalizeReplyToMessageId("1.5"), null);
  assert.equal(normalizeReplyToMessageId("x".repeat(10)), null);
  assert.equal(normalizeReplyToMessageId("1".repeat(21)), null);
});

test("manual message text is escaped before Telegram HTML delivery", () => {
  assert.equal(
    escapeTelegramHtml("MIB & <friends> \"hello\" 'world'"),
    "MIB &amp; &lt;friends&gt; &quot;hello&quot; &#39;world&#39;",
  );
});

test("manual message request IDs must be valid UUIDs", () => {
  assert.equal(isValidControlRequestId("550e8400-e29b-41d4-a716-446655440000"), true);
  assert.equal(isValidControlRequestId("550e8400-e29b-01d4-a716-446655440000"), false);
  assert.equal(isValidControlRequestId("not-a-uuid"), false);
});


test("community action body parsing reads JSON from an unparsed Node request stream", async () => {
  const raw = JSON.stringify({ action: "set_response_pause", chatId: "-100123", paused: false });
  const req = {
    headers: { "content-length": String(Buffer.byteLength(raw)) },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(raw.slice(0, 13), "utf8");
      yield Buffer.from(raw.slice(13), "utf8");
    },
  };

  assert.deepEqual(await readBody(req), {
    action: "set_response_pause",
    chatId: "-100123",
    paused: false,
  });
});

test("community action body parsing preserves framework-parsed JSON and rejects oversized streams", async () => {
  const parsed = { action: "set_slash_commands_enabled", chatId: "-100123", enabled: true };
  assert.deepEqual(await readBody({ headers: {}, body: parsed }), parsed);

  const oversized = {
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.alloc(24_001, 0x20);
    },
  };
  assert.equal(await readBody(oversized), null);
});
