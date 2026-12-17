import test from "node:test";
import assert from "node:assert/strict";
import { startCloudRunServer } from "../src/cloud-run.js";

const databaseUrl = process.env.DATABASE_URL;

test("Cloud Run HTTP adapter serves health checks and rejects unknown routes", { skip: !databaseUrl }, async () => {
  const runtime = await startCloudRunServer({
    DATABASE_URL: databaseUrl,
    DB_POOL_MAX: "2",
    PORT: "0",
    TELEGRAM_BOT_TOKEN: "test-token",
    WEBHOOK_SECRET: "test-webhook-secret",
    ZAI_API_KEY: "test-zai-key",
    GEMINI_API_KEY: "test-gemini-key",
    CREATOR_TELEGRAM_ID: "123456789",
  });

  try {
    const address = runtime.server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const health = await fetch(baseUrl);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      ok: true,
      service: "MIB Intelligence",
      status: "running",
    });

    const unauthorized = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong-secret" },
      body: "{}",
    });
    assert.equal(unauthorized.status, 401);

    const invalidJson = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test-webhook-secret" },
      body: "{",
    });
    assert.equal(invalidJson.status, 400);

    const missing = await fetch(`${baseUrl}/not-found`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve, reject) => {
      runtime.server.close(error => error ? reject(error) : resolve());
    });
    await runtime.DB.close();
  }
});
