import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  CONTROL_SESSION_TTL_SECONDS,
  createControlSession,
  verifyControlSession,
  verifyTelegramInitData,
} from "../src/control-auth.js";

const BOT_TOKEN = "123456789:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM";
const CREATOR_ID = "7000000000000001";
const NOW = 1_800_000_000_000;

function makeInitData(options = {}) {
  const values = {
    auth_date: String(Math.floor((options.now ?? NOW) / 1000)),
    chat_type: options.chatType ?? "private",
    user: JSON.stringify({ id: Number(options.userId ?? CREATOR_ID), first_name: "Creator" }),
    query_id: "query-example",
  };
  const checkString = Object.entries(values)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => key + "=" + value)
    .join("\n");
  const secretKey = createHmac("sha256", BOT_TOKEN).update("WebAppData").digest();
  const hash = createHmac("sha256", secretKey).update(checkString).digest("hex");
  const params = new URLSearchParams({ ...values, hash });
  return options.tamper ? params.toString().replace("Creator", "Attacker") : params.toString();
}

test("Telegram init data is accepted only for the configured creator", () => {
  const result = verifyTelegramInitData(makeInitData(), {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  });
  assert.equal(result.userId, CREATOR_ID);
  assert.equal(result.firstName, "Creator");
});

test("Telegram init data rejects invalid signatures and duplicate parameters", () => {
  assert.equal(verifyTelegramInitData(makeInitData({ tamper: true }), {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  }), null);

  const valid = makeInitData();
  assert.equal(verifyTelegramInitData(valid + "&hash=" + "a".repeat(64), {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  }), null);
});

test("Telegram init data rejects other users and non-private chat contexts", () => {
  assert.equal(verifyTelegramInitData(makeInitData({ userId: "123" }), {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  }), null);

  assert.equal(verifyTelegramInitData(makeInitData({ chatType: "group" }), {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  }), null);
});

test("Telegram init data enforces a bounded auth_date window", () => {
  const stale = makeInitData({ now: NOW - 11 * 60 * 1000 });
  const future = makeInitData({ now: NOW + 60 * 1000 });

  assert.equal(verifyTelegramInitData(stale, {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  }), null);
  assert.equal(verifyTelegramInitData(future, {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  }), null);
});

test("creator session is signed, time-limited, and bound to the creator identity", () => {
  const created = createControlSession(makeInitData(), {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  });
  assert.ok(created);
  assert.equal(created.expiresAt, Math.floor(NOW / 1000) + CONTROL_SESSION_TTL_SECONDS);
  assert.match(created.sessionId, /^[0-9a-f-]{36}$/i);

  const verified = verifyControlSession(created.token, {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  });
  assert.equal(verified.userId, CREATOR_ID);
  assert.equal(verified.sessionId, created.sessionId);

  assert.equal(verifyControlSession(created.token + "x", {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW,
  }), null);
  assert.equal(verifyControlSession(created.token, {
    botToken: BOT_TOKEN,
    creatorId: "123",
    now: NOW,
  }), null);
  assert.equal(verifyControlSession(created.token, {
    botToken: BOT_TOKEN,
    creatorId: CREATOR_ID,
    now: NOW + CONTROL_SESSION_TTL_SECONDS * 1000 + 1000,
  }), null);
});

test("missing credentials fail closed", () => {
  assert.equal(verifyTelegramInitData(makeInitData(), { creatorId: CREATOR_ID, now: NOW }), null);
  assert.equal(createControlSession(makeInitData(), { creatorId: CREATOR_ID, now: NOW }), null);
  assert.equal(verifyControlSession("invalid", { creatorId: CREATOR_ID, now: NOW }), null);
});
