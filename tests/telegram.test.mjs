import test from "node:test";
import assert from "node:assert/strict";
import { sendTelegramMessage, splitTelegramMessage } from "../src/telegram.js";

test("Telegram message splitting respects the platform size limit", () => {
  const original = ("Содержательное сообщение с Unicode 🙂 и длинным текстом. ").repeat(180);
  const parts = splitTelegramMessage(original);
  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => Array.from(part).length <= 3800));
  assert.equal(parts.join(""), original);
});

test("Telegram message splitting preserves paragraph boundaries and Unicode", () => {
  const original = "Первая строка.\n\n" + "🙂".repeat(5000) + "\nПоследняя строка.";
  const parts = splitTelegramMessage(original);
  assert.ok(parts.every(part => Array.from(part).length <= 3800));
  assert.equal(parts.join(""), original);
});


test("Telegram API ok=false is treated as a failed delivery", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ ok: false, description: "Bad Request: chat not found" }),
  });
  try {
    await assert.rejects(
      sendTelegramMessage({ TELEGRAM_BOT_TOKEN: "test-token" }, 123, "Report"),
      /Telegram sendMessage was not accepted: Bad Request: chat not found/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
