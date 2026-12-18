import test from "node:test";
import assert from "node:assert/strict";
import { sendTelegramMessage, splitTelegramHtmlMessage, splitTelegramMessage } from "../src/telegram.js";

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


test("Telegram HTML splitting keeps tags balanced across message boundaries", () => {
  const original = "<b>Заголовок</b> " + "<a href=\"https://example.com\">" + "🙂&amp;текст ".repeat(900) + "</a> <i>конец</i>";
  const parts = splitTelegramHtmlMessage(original);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(Array.from(part.replace(/<[^>]*>/g, "").replace(/&(?:#\\d+|#x[\\da-f]+|[a-z][a-z\\d]+);/gi, "x")).length <= 3800);
    const stack = [];
    for (const token of part.match(/<\\/?[a-zA-Z0-9-]+(?:\\s+[^>]*)?>/g) || []) {
      const name = token.match(/^<\\/?([a-zA-Z0-9-]+)/)[1].toLowerCase();
      if (token.startsWith("</")) assert.equal(stack.pop(), name);
      else if (!token.endsWith("/>")) stack.push(name);
    }
    assert.equal(stack.length, 0);
  }
  const visible = parts.join("").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&");
  const expected = original.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&");
  assert.equal(visible, expected);
});
