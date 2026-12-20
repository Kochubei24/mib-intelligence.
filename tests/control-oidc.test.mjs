import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  TELEGRAM_LOGIN_ISSUER,
  buildTelegramAuthorizationUrl,
  createTelegramLoginTransaction,
  signTelegramLoginTransaction,
  verifyTelegramLoginTransaction,
  verifyTelegramIdToken,
} from "../src/control-oidc.js";

const CLIENT_ID = "123456789";
const CREATOR_ID = "7000000000000001";
const CLIENT_SECRET = "test-telegram-client-secret";
const NONCE = "N".repeat(43);
const NOW = 1_800_000_000_000;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" }] };

function makeToken(overrides = {}) {
  const header = { alg: "RS256", typ: "JWT", kid: "test-key" };
  const claims = {
    iss: TELEGRAM_LOGIN_ISSUER, aud: CLIENT_ID, sub: "telegram-user-subject",
    id: Number(CREATOR_ID), iat: Math.floor(NOW / 1000),
    exp: Math.floor(NOW / 1000) + 3600, nonce: NONCE,
    name: "Creator", preferred_username: "creator", ...overrides,
  };
  const unsigned = Buffer.from(JSON.stringify(header)).toString("base64url") + "." +
    Buffer.from(JSON.stringify(claims)).toString("base64url");
  return unsigned + "." + sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url");
}

test("Telegram login transaction is signed, expiring, and tamper resistant", () => {
  const transaction = createTelegramLoginTransaction({ now: NOW });
  const signed = signTelegramLoginTransaction(transaction, CLIENT_SECRET);
  assert.deepEqual(verifyTelegramLoginTransaction(signed, CLIENT_SECRET, { now: NOW }), transaction);
  assert.equal(verifyTelegramLoginTransaction(signed + "x", CLIENT_SECRET, { now: NOW }), null);
  assert.equal(verifyTelegramLoginTransaction(signed, "wrong-secret", { now: NOW }), null);
  assert.equal(verifyTelegramLoginTransaction(signed, CLIENT_SECRET, { now: NOW + 11 * 60 * 1000 }), null);
});

test("Telegram authorization URL requests only identity scopes and uses PKCE", () => {
  const transaction = createTelegramLoginTransaction({ now: NOW });
  const url = new URL(buildTelegramAuthorizationUrl({
    clientId: CLIENT_ID,
    redirectUri: "https://mib-intelligence.vercel.app/api/control/callback",
    transaction,
  }));
  assert.equal(url.origin, "https://oauth.telegram.org");
  assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("scope"), "openid profile");
  assert.equal(url.searchParams.get("state"), transaction.state);
  assert.equal(url.searchParams.get("nonce"), transaction.nonce);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"),
    createHash("sha256").update(transaction.codeVerifier).digest("base64url"));
});

test("Telegram OIDC ID token verifies signature, issuer, audience, nonce, and creator ID", async () => {
  assert.deepEqual(await verifyTelegramIdToken(makeToken(), {
    clientId: CLIENT_ID, creatorId: CREATOR_ID, nonce: NONCE, now: NOW, jwks,
  }), { userId: CREATOR_ID, name: "Creator", username: "creator" });
});

test("Telegram OIDC rejects a different Telegram account", async () => {
  assert.equal(await verifyTelegramIdToken(makeToken({ id: 123 }), {
    clientId: CLIENT_ID, creatorId: CREATOR_ID, nonce: NONCE, now: NOW, jwks,
  }), null);
});

test("Telegram OIDC rejects missing or malformed subject claims", async () => {
  for (const sub of [undefined, "", 123]) {
    assert.equal(await verifyTelegramIdToken(makeToken({ sub }), {
      clientId: CLIENT_ID, creatorId: CREATOR_ID, nonce: NONCE, now: NOW, jwks,
    }), null);
  }
});

test("Telegram OIDC rejects invalid issuer, audience, nonce, and time claims", async () => {
  for (const claims of [
    { iss: "https://attacker.invalid" },
    { aud: "987654321" },
    { nonce: "wrong" },
    { exp: Math.floor(NOW / 1000) - 1 },
    { iat: Math.floor(NOW / 1000) + 120 },
    { exp: Math.floor(NOW / 1000) - 1, iat: Math.floor(NOW / 1000) - 60 },
    { nbf: Math.floor(NOW / 1000) + 60 },
    { nbf: "not-a-timestamp" },
    { azp: "987654321" },
  ]) {
    assert.equal(await verifyTelegramIdToken(makeToken(claims), {
      clientId: CLIENT_ID, creatorId: CREATOR_ID, nonce: NONCE, now: NOW, jwks,
    }), null);
  }
});

test("Telegram OIDC accepts multiple audiences only when authorized party matches", async () => {
  assert.deepEqual(await verifyTelegramIdToken(makeToken({
    aud: [CLIENT_ID, "another-audience"],
    azp: CLIENT_ID,
  }), {
    clientId: CLIENT_ID, creatorId: CREATOR_ID, nonce: NONCE, now: NOW, jwks,
  }), { userId: CREATOR_ID, name: "Creator", username: "creator" });
});

test("Telegram OIDC rejects unknown signing keys and non-RS256 algorithms", async () => {
  const otherPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "other-key" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: TELEGRAM_LOGIN_ISSUER, aud: CLIENT_ID, id: Number(CREATOR_ID),
    iat: Math.floor(NOW / 1000), exp: Math.floor(NOW / 1000) + 3600, nonce: NONCE,
  })).toString("base64url");
  const unsigned = header + "." + payload;
  const unknownKeyToken = unsigned + "." + sign("RSA-SHA256", Buffer.from(unsigned), otherPair.privateKey).toString("base64url");
  assert.equal(await verifyTelegramIdToken(unknownKeyToken, {
    clientId: CLIENT_ID, creatorId: CREATOR_ID, nonce: NONCE, now: NOW, jwks,
  }), null);

  const noneToken = Buffer.from(JSON.stringify({ alg: "none", kid: "test-key" })).toString("base64url") + "." + payload + ".AA";
  assert.equal(await verifyTelegramIdToken(noneToken, {
    clientId: CLIENT_ID, creatorId: CREATOR_ID, nonce: NONCE, now: NOW, jwks,
  }), null);
});
