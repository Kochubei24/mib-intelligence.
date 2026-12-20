import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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

test("normalizes Vercel's rewritten API destination to the application webhook path", () => {
  const request = toWebRequest({
    method: "POST",
    url: "/api/webhook?source=telegram",
    headers: { host: "mib-example.vercel.app", "content-type": "application/json" },
    body: { update_id: 789 },
  });

  assert.equal(request.url, "https://mib-example.vercel.app/webhook?source=telegram");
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

test("Vercel cleanup, recovery, and daily learning schedules stay independently budgeted", async () => {
  const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.equal(config.schedules["history-artifact-cleanup"].schedule, "0 */6 * * *");
  assert.equal(config.schedules["history-workflow-recovery"].schedule, "*/15 * * * *");
  assert.equal(config.schedules["history-artifact-cleanup"].path, "/api/cron/cleanup-history-jobs");
  assert.equal(config.schedules["history-workflow-recovery"].path, "/api/cron/recover-history-jobs");
  assert.equal(config.schedules["history-artifact-cleanup"].timezone, "Europe/Kyiv");
  assert.equal(config.schedules["history-workflow-recovery"].timezone, "Europe/Kyiv");
  assert.equal(config.schedules["history-artifact-cleanup"].requestMethod, "GET");
  assert.equal(config.schedules["history-workflow-recovery"].requestMethod, "GET");
  assert.equal(config.schedules["daily-learning"].schedule, "15 4 * * *");
  assert.equal(config.schedules["daily-learning"].path, "/api/cron/daily-learning");
  assert.equal(config.schedules["daily-learning"].timezone, "Europe/Kyiv");
  assert.equal(config.schedules["daily-learning"].jitter, 15);
  assert.equal(config.schedules["daily-learning"].requestMethod, "GET");
  assert.deepEqual(Object.keys(config.schedules).sort(), [
    "daily-learning",
    "history-artifact-cleanup",
    "history-workflow-recovery",
  ]);
});
