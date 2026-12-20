import test from "node:test";
import assert from "node:assert/strict";
import {
  createControlSessionForUser,
  CONTROL_SESSION_TTL_SECONDS,
} from "../src/control-auth.js";
import {
  isControlSessionId,
  listActiveControlSessions,
  saveControlSession,
  verifyStoredControlSession,
} from "../src/control-session-store.js";

const BOT_TOKEN = "123456789:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM";
const CREATOR_ID = "7000000000000001";
const NOW = 1_800_000_000_000;

function signedSession() {
  return createControlSessionForUser(CREATOR_ID, { botToken: BOT_TOKEN, creatorId: CREATOR_ID, now: NOW });
}

test("session IDs are UUIDs and sessions are written with bounded device labels", async () => {
  const session = signedSession();
  let query = "";
  let params = [];
  const db = { prepare(sql) { query = sql; return { bind(...values) { params = values; return this; }, async run() { return { meta: { changes: 1 } }; } }; } };
  await saveControlSession(db, session, CREATOR_ID, "Browser\nInjected");
  assert.match(query, /INSERT INTO control_sessions/);
  assert.equal(params[0], session.sessionId);
  assert.equal(params[1], CREATOR_ID);
  assert.equal(params[2], session.expiresAt);
  assert.equal(params[3], "Browser Injected");
  assert.ok(isControlSessionId(session.sessionId));
  assert.equal(isControlSessionId("not-a-session"), false);
});

test("stored session verification checks signature, creator, expiry and revocation state", async () => {
  const session = signedSession();
  let queried = false;
  const validDb = { prepare() { return { bind() { return this; }, async first() { queried = true; return { session_id: session.sessionId }; } }; } };
  const verified = await verifyStoredControlSession(validDb, session.token, {
    botToken: BOT_TOKEN, creatorId: CREATOR_ID, now: NOW,
  });
  assert.equal(verified.sessionId, session.sessionId);
  assert.equal(queried, true);

  const revokedDb = { prepare() { return { bind() { return this; }, async first() { return null; } }; } };
  assert.equal(await verifyStoredControlSession(revokedDb, session.token, {
    botToken: BOT_TOKEN, creatorId: CREATOR_ID, now: NOW,
  }), null);

  assert.equal(await verifyStoredControlSession(validDb, "tampered", {
    botToken: BOT_TOKEN, creatorId: CREATOR_ID, now: NOW,
  }), null);
  assert.equal(await verifyStoredControlSession(validDb, session.token, {
    botToken: BOT_TOKEN, creatorId: "123", now: NOW,
  }), null);
  assert.equal(await verifyStoredControlSession(validDb, session.token, {
    botToken: BOT_TOKEN, creatorId: CREATOR_ID, now: NOW + CONTROL_SESSION_TTL_SECONDS * 1000 + 1000,
  }), null);
});

test("active session list identifies only the current browser session", async () => {
  const session = signedSession();
  const other = signedSession();
  const db = { prepare() { return { bind() { return this; }, async all() { return { results: [
    { session_id: session.sessionId, created_at: "2026-12-20T10:00:00Z", expires_at: "2026-12-20T18:00:00Z", user_agent: "Current" },
    { session_id: other.sessionId, created_at: "2026-12-19T10:00:00Z", expires_at: "2026-12-19T18:00:00Z", user_agent: "Other" },
  ] }; } }; } };
  const rows = await listActiveControlSessions(db, CREATOR_ID, session.sessionId);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].isCurrent, true);
  assert.equal(rows[1].isCurrent, false);
});

test("old revoked and expired sessions are pruned in a bounded batch", async () => {
  let query = "";
  let limit = 0;
  const db = { prepare(sql) { query = sql; return { bind(value) { limit = value; return this; }, async all() { return { results: [{ session_id: "x" }, { session_id: "y" }] }; } }; } };
  const { pruneControlSessions } = await import("../src/control-session-store.js");
  assert.equal(await pruneControlSessions(db, { limit: 999999 }), 2);
  assert.match(query, /INTERVAL '30 days'/);
  assert.match(query, /DELETE FROM control_sessions/);
  assert.equal(limit, 5000);
});
