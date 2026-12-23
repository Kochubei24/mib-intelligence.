import test from "node:test";
import assert from "node:assert/strict";
import { formatCreatorDiagnostic, reportCreatorDiagnostic } from "../src/creator-diagnostics.js";

const telegramOk = (chatId, text) => new Response(JSON.stringify({
  ok: true,
  result: {
    message_id: 701,
    date: 1798040000,
    chat: { id: chatId, type: "private" },
    text,
  },
}), { status: 200, headers: { "content-type": "application/json" } });

test("Creator diagnostic contains technical context and redacts credentials", () => {
  const text = formatCreatorDiagnostic({
    name: "GeminiInferenceError",
    provider: "gemini",
    status: 503,
    providerCode: "UNAVAILABLE",
    errorType: "Unknown provider error",
    message: "Bearer super-secret-token; key AIza123456789012345678901234567890",
  }, {
    stage: "history-agent",
    chatId: "-100123",
    requesterUserId: "42",
    messageId: "900",
    updateId: "1200",
  });

  assert.match(text, /Технический отчёт MIB/);
  assert.match(text, /GeminiInferenceError/);
  assert.match(text, /HTTP:<\/b> 503/);
  assert.match(text, /history-agent/);
  assert.match(text, /-100123/);
  assert.match(text, /42/);
  assert.match(text, /1200/);
  assert.doesNotMatch(text, /super-secret-token|AIza123456789012345678901234567890/);
});

test("group diagnostics are delivered only to the Creator's private Telegram chat", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return telegramOk(123456789, calls.at(-1).body.text);
  };

  try {
    const result = await reportCreatorDiagnostic({
      CREATOR_TELEGRAM_ID: "123456789",
      TELEGRAM_BOT_TOKEN: "bot-token",
      DB: {},
    }, Object.assign(new Error("provider returned HTTP 503"), {
      name: "GeminiInferenceError",
      provider: "gemini",
      status: 503,
    }), {
      stage: "conversation-agent",
      chatId: "-100555",
      chatType: "supergroup",
      requesterUserId: 9001,
      messageId: 88,
    });

    assert.equal(result.delivered, true);
    assert.equal(result.sentToCurrentChat, false);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/botbot-token\/sendMessage$/);
    assert.equal(String(calls[0].body.chat_id), "123456789");
    assert.equal(String(calls[0].body.chat_id), "123456789");
    assert.match(calls[0].body.text, /-100555/);
    assert.match(calls[0].body.text, /9001/);
    assert.match(calls[0].body.text, /HTTP:<\/b> 503/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Creator private-chat failures return the diagnostic without sending a duplicate message", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error("The diagnostic must use the current private reply path");
  };
  try {
    const result = await reportCreatorDiagnostic({
      CREATOR_TELEGRAM_ID: "123456789",
      TELEGRAM_BOT_TOKEN: "bot-token",
      DB: {},
    }, new Error("Gemini unavailable"), {
      stage: "summary",
      chatId: 123456789,
      chatType: "private",
      inlineResponse: true,
    });

    assert.equal(result.delivered, true);
    assert.equal(result.sentToCurrentChat, true);
    assert.match(result.text, /Технический отчёт MIB/);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("missing Creator routing configuration never falls back to the originating group", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error("Telegram must not be called");
  };
  try {
    const result = await reportCreatorDiagnostic({
      TELEGRAM_BOT_TOKEN: "bot-token",
      DB: {},
    }, new Error("Gemini unavailable"), {
      stage: "chat",
      chatId: "-100555",
      chatType: "supergroup",
    });

    assert.equal(result.delivered, false);
    assert.equal(result.sentToCurrentChat, false);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
