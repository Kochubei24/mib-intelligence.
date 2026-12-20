import test from "node:test";
import assert from "node:assert/strict";
import handler, { readQueueHealth } from "../api/control/security.js";
import { createControlSessionForUser } from "../src/control-auth.js";
import { saveControlSession, verifyStoredControlSession } from "../src/control-session-store.js";
import { getDatabase } from "../src/vercel-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL;
const CREATOR_ID = "7000000000000101";
const BOT_TOKEN = "123456789:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM";
const HOST = "mib-intelligence.vercel.app";

function responseRecorder() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(body = "") { this.body = String(body); },
  };
}

async function invoke(method, { token = "", origin = `https://${HOST}`, body = null } = {}) {
  const req = {
    method,
    headers: {
      host: HOST,
      "x-forwarded-host": HOST,
      "x-forwarded-proto": "https",
      ...(origin ? { origin } : {}),
      ...(token ? { cookie: `mib_control_session=${token}` } : {}),
      ...(body !== null ? { "content-type": "application/json" } : {}),
    },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  };
  const res = responseRecorder();
  await handler(req, res);
  let data = null;
  try { data = JSON.parse(res.body); } catch {}
  return { status: res.statusCode, headers: res.headers, body: res.body, data };
}

test("security queue health only counts tasks belonging to authorized communities", async () => {
  let sql = "";
  const db = {
    prepare(statement) {
      sql = statement;
      return {
        async first() {
          return {
            incoming_pending: "2",
            history_pending: "3",
            notifications_pending: "4",
            personality_pending: "5",
          };
        },
      };
    },
  };

  assert.deepEqual(await readQueueHealth(db), {
    status: "ok",
    incomingPending: 2,
    historyPending: 3,
    notificationsPending: 4,
    personalityPending: 5,
  });
  assert.ok(sql.includes("EXISTS (SELECT 1 FROM authorized_chats AS allowed WHERE allowed.chat_id = task.chat_id)"));
  assert.match(sql, /JOIN authorized_chats AS allowed ON allowed\.chat_id = job\.chat_id/);
  assert.match(sql, /JOIN authorized_chats AS allowed ON allowed\.chat_id = state\.chat_id/);
  assert.equal((sql.match(/JOIN authorized_chats AS allowed/g) || []).length, 3);
});

test("Security API enforces Creator sessions, same-origin mutations, safe health output and revocation", {
  skip: !DATABASE_URL,
}, async () => {
  const envKeys = ["DATABASE_URL", "TELEGRAM_BOT_TOKEN", "CREATOR_TELEGRAM_ID", "GEMINI_API_KEY"];
  const originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  let db;
  const sessions = [];
  try {
    process.env.DATABASE_URL = DATABASE_URL;
    process.env.TELEGRAM_BOT_TOKEN = BOT_TOKEN;
    process.env.CREATOR_TELEGRAM_ID = CREATOR_ID;
    delete process.env.GEMINI_API_KEY;

    db = await getDatabase(process.env);
    const current = createControlSessionForUser(CREATOR_ID, { botToken: BOT_TOKEN, creatorId: CREATOR_ID });
    const other = createControlSessionForUser(CREATOR_ID, { botToken: BOT_TOKEN, creatorId: CREATOR_ID });
    const third = createControlSessionForUser(CREATOR_ID, { botToken: BOT_TOKEN, creatorId: CREATOR_ID });
    sessions.push(current, other, third);
    await Promise.all(sessions.map(session => saveControlSession(db, session, CREATOR_ID, "Security API integration test")));

    globalThis.fetch = async (url, options = {}) => {
      assert.equal(String(url), `https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo`);
      assert.equal(options.method, "GET");
      return {
        ok: true,
        async json() {
          return {
            ok: true,
            result: {
              url: "https://private-webhook.example/secret-path",
              pending_update_count: 3,
            },
          };
        },
      };
    };

    const anonymous = await invoke("GET");
    assert.equal(anonymous.status, 401);

    const csrf = await invoke("POST", {
      token: current.token,
      origin: "https://attacker.example",
      body: { action: "save_setting", key: "context_message_limit", value: 75 },
    });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.data.error, "origin_rejected");

    const snapshot = await invoke("GET", { token: current.token });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.data.ok, true);
    assert.equal(snapshot.data.sessions.length, 3);
    assert.equal(snapshot.data.sessions.filter(session => session.isCurrent).length, 1);
    assert.equal(snapshot.data.services.database.status, "ok");
    assert.equal(snapshot.data.services.gemini.status, "not_configured");
    assert.equal(snapshot.data.services.telegram.status, "ok");
    assert.equal(snapshot.data.services.telegram.pendingUpdates, 3);
    assert.equal(snapshot.body.includes(BOT_TOKEN), false);
    assert.equal(snapshot.body.includes("private-webhook.example"), false);

    const saved = await invoke("POST", {
      token: current.token,
      body: { action: "save_setting", key: "context_message_limit", value: 75 },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data.setting, { key: "context_message_limit", value: 75 });
    const storedSetting = await db.prepare(
      "SELECT setting_value FROM control_global_settings WHERE setting_key = 'context_message_limit'"
    ).first();
    assert.equal(Number(storedSetting.setting_value), 75);
    const audit = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM control_audit_events " +
      "WHERE actor_telegram_id = ? AND action = 'global_setting_updated' AND details->>'key' = 'context_message_limit'"
    ).bind(CREATOR_ID).first();
    assert.ok(Number(audit.count) >= 1);

    const revoked = await invoke("POST", {
      token: current.token,
      body: { action: "revoke_session", sessionId: other.sessionId },
    });
    assert.equal(revoked.status, 200);
    assert.equal(await verifyStoredControlSession(db, other.token, {
      botToken: BOT_TOKEN, creatorId: CREATOR_ID,
    }), null);

    const revokedOthers = await invoke("POST", {
      token: current.token,
      body: { action: "revoke_others" },
    });
    assert.equal(revokedOthers.status, 200);
    assert.equal(revokedOthers.data.revokedCount, 1);
    assert.ok(await verifyStoredControlSession(db, current.token, {
      botToken: BOT_TOKEN, creatorId: CREATOR_ID,
    }));
    assert.equal(await verifyStoredControlSession(db, third.token, {
      botToken: BOT_TOKEN, creatorId: CREATOR_ID,
    }), null);
  } finally {
    globalThis.fetch = originalFetch;
    if (db) {
      await db.prepare("DELETE FROM control_sessions WHERE user_id = ?").bind(CREATOR_ID).run().catch(() => {});
      await db.prepare("DELETE FROM control_global_settings WHERE setting_key = 'context_message_limit'").run().catch(() => {});
      await db.prepare(
        "DELETE FROM control_audit_events WHERE actor_telegram_id = ? AND action = 'global_setting_updated' " +
        "AND details->>'key' = 'context_message_limit'"
      ).bind(CREATOR_ID).run().catch(() => {});
      await db.close().catch(() => {});
    }
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
});
