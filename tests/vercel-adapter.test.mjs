import test from "node:test";
import assert from "node:assert/strict";
import { toWebRequest } from "../api/webhook.js";

test("adapts Telegram JSON updates and preserves the webhook secret header", async () => {
  const request = toWebRequest({
    method: "POST",
    url: "/webhook?source=telegram",
    headers: {
      "x-forwarded-host": "mib-example.vercel.app",
      "x-forwarded-proto": "https",
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "test-secret",
    },
    body: { update_id: 123, message: { text: "Привет, MIB 🖤" } },
  });

  assert.equal(request.url, "https://mib-example.vercel.app/webhook?source=telegram");
  assert.equal(request.headers.get("x-telegram-bot-api-secret-token"), "test-secret");
  assert.deepEqual(await request.json(), {
    update_id: 123,
    message: { text: "Привет, MIB 🖤" },
  });
});

test("adapts a raw JSON string body without changing its contents", async () => {
  const request = toWebRequest({
    method: "POST",
    url: "/webhook",
    headers: { host: "mib-example.vercel.app", "content-type": "application/json" },
    body: '{"update_id":456}',
  });

  assert.equal(await request.text(), '{"update_id":456}');
});

test("creates GET requests without a request body", () => {
  const request = toWebRequest({ method: "GET", url: "/", headers: { host: "mib-example.vercel.app" } });
  assert.equal(request.method, "GET");
  assert.equal(request.body, null);
});
