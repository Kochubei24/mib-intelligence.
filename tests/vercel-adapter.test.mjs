import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { toWebRequest } from "../api/webhook.js";
import { getPostgresPoolMax } from "../src/vercel-runtime.js";

test("PostgreSQL pool reserves a second connection only for the protected Agent Lab Preview", () => {
  assert.equal(getPostgresPoolMax({}), 1);
  assert.equal(getPostgresPoolMax({ VERCEL_ENV: "production", AGENT_LAB_ENABLED: "1" }), 1);
  assert.equal(getPostgresPoolMax({
    VERCEL_ENV: "preview",
    AGENT_LAB_ENABLED: "1",
  }), 2);
  assert.equal(getPostgresPoolMax({
    VERCEL_ENV: "preview",
    AGENT_LAB_ENABLED: "1",
    DB_POOL_MAX: "4",
  }), 4);
  assert.equal(getPostgresPoolMax({
    VERCEL_ENV: "preview",
    AGENT_LAB_ENABLED: "0",
  }), 1);
});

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

test("new chat-history search index is scoped to the isolated Agent Lab Preview migration", async () => {
  const source = await readFile(new URL("../src/postgres-db.js", import.meta.url), "utf8");
  assert.match(source, /034_agent_lab_full_text_search\.sql[^\n]*agentLabPreviewOnly:\s*true/u);
  assert.match(source, /035_agent_lab_trigram_search\.sql[^\n]*agentLabPreviewOnly:\s*true/u);
  const migration = await readFile(new URL("../migrations/034_agent_lab_full_text_search.sql", import.meta.url), "utf8");
  assert.match(migration, /USING GIN/u);
  assert.match(migration, /to_tsvector\('russian'/u);
  assert.match(migration, /to_tsvector\('english'/u);
  const fuzzyMigration = await readFile(new URL("../migrations/035_agent_lab_trigram_search.sql", import.meta.url), "utf8");
  assert.match(fuzzyMigration, /CREATE EXTENSION IF NOT EXISTS pg_trgm/u);
  assert.match(fuzzyMigration, /USING GIN \(lower\(text\) gin_trgm_ops\)/u);
});

test("Agent Lab route enables Vercel request cancellation and retains a 180-second hard limit", async () => {
  const source = await readFile(new URL("../nitro.config.ts", import.meta.url), "utf8");
  assert.match(source, /"\/api\/agent-lab":\s*\{\s*maxDuration:\s*180,\s*supportsCancellation:\s*true\s*\}/u);
});

test("Vercel cleanup and recovery schedules stay independently budgeted; memory learning is not scheduled", async () => {
  const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.equal(config.schedules["history-artifact-cleanup"].schedule, "0 */6 * * *");
  assert.equal(config.schedules["history-workflow-recovery"].schedule, "*/15 * * * *");
  assert.equal(config.schedules["history-artifact-cleanup"].path, "/api/cron/cleanup-history-jobs");
  assert.equal(config.schedules["history-workflow-recovery"].path, "/api/cron/recover-history-jobs");
  assert.equal(config.schedules["history-artifact-cleanup"].timezone, "Europe/Kyiv");
  assert.equal(config.schedules["history-workflow-recovery"].timezone, "Europe/Kyiv");
  assert.equal(config.schedules["history-artifact-cleanup"].requestMethod, "GET");
  assert.equal(config.schedules["history-workflow-recovery"].requestMethod, "GET");
  assert.deepEqual(Object.keys(config.schedules).sort(), [
    "history-artifact-cleanup",
    "history-workflow-recovery",
  ]);
  assert.equal(config.schedules["daily-learning"], undefined);
});
