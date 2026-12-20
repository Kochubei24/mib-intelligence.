import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
} from "node:crypto";

export const TELEGRAM_LOGIN_ISSUER = "https://oauth.telegram.org";
export const TELEGRAM_LOGIN_AUTH_URL = "https://oauth.telegram.org/auth";
export const TELEGRAM_LOGIN_JWKS_URL = "https://oauth.telegram.org/.well-known/jwks.json";
export const TELEGRAM_LOGIN_TRANSACTION_TTL_SECONDS = 10 * 60;

function deriveTransactionKey(clientSecret) {
  return createHmac("sha256", clientSecret)
    .update("MIB_CONTROL_LOGIN_TRANSACTION_V1")
    .digest();
}

function decodeJsonSegment(segment) {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

export function createTelegramLoginTransaction(options = {}) {
  const issuedAt = Math.floor((options.now ?? Date.now()) / 1000);
  return {
    state: randomBytes(32).toString("base64url"),
    nonce: randomBytes(32).toString("base64url"),
    codeVerifier: randomBytes(32).toString("base64url"),
    issuedAt,
    expiresAt: issuedAt + TELEGRAM_LOGIN_TRANSACTION_TTL_SECONDS,
  };
}

export function signTelegramLoginTransaction(transaction, clientSecret) {
  if (!transaction || !clientSecret) throw new TypeError("A transaction and Telegram Login client secret are required.");
  const payload = Buffer.from(JSON.stringify(transaction)).toString("base64url");
  const signature = createHmac("sha256", deriveTransactionKey(clientSecret))
    .update(payload)
    .digest("base64url");
  return payload + "." + signature;
}

export function verifyTelegramLoginTransaction(token, clientSecret, options = {}) {
  if (typeof token !== "string" || token.length > 2048 || !clientSecret) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;

  const expected = createHmac("sha256", deriveTransactionKey(clientSecret))
    .update(parts[0])
    .digest();
  const supplied = Buffer.from(parts[1], "base64url");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;

  let transaction;
  try {
    transaction = decodeJsonSegment(parts[0]);
  } catch {
    return null;
  }

  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  if (
    !transaction ||
    typeof transaction.state !== "string" ||
    transaction.state.length < 32 ||
    typeof transaction.nonce !== "string" ||
    transaction.nonce.length < 32 ||
    typeof transaction.codeVerifier !== "string" ||
    transaction.codeVerifier.length < 43 ||
    transaction.codeVerifier.length > 128 ||
    !Number.isSafeInteger(transaction.issuedAt) ||
    !Number.isSafeInteger(transaction.expiresAt) ||
    transaction.expiresAt <= nowSeconds ||
    transaction.issuedAt > nowSeconds + 30 ||
    transaction.expiresAt - transaction.issuedAt !== TELEGRAM_LOGIN_TRANSACTION_TTL_SECONDS
  ) return null;

  return transaction;
}

export function buildTelegramAuthorizationUrl(options = {}) {
  const clientId = String(options.clientId || "");
  const redirectUri = String(options.redirectUri || "");
  const transaction = options.transaction;
  if (!/^\d+$/.test(clientId) || !redirectUri || !transaction) {
    throw new TypeError("Telegram Login client ID, redirect URI, and transaction are required.");
  }

  const challenge = createHash("sha256").update(transaction.codeVerifier).digest("base64url");
  const url = new URL(TELEGRAM_LOGIN_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid profile",
    state: transaction.state,
    nonce: transaction.nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

export async function verifyTelegramIdToken(token, options = {}) {
  const clientId = String(options.clientId || "");
  const creatorId = String(options.creatorId || "");
  const expectedNonce = String(options.nonce || "");
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 16_384 ||
    !/^\d+$/.test(clientId) ||
    !/^\d+$/.test(creatorId) ||
    !expectedNonce
  ) return null;

  const parts = token.split(".");
  if (parts.length !== 3 || parts.some(part => !part)) return null;

  let header;
  let claims;
  try {
    header = decodeJsonSegment(parts[0]);
    claims = decodeJsonSegment(parts[1]);
  } catch {
    return null;
  }

  if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return null;
  if (!claims || claims.iss !== TELEGRAM_LOGIN_ISSUER || claims.nonce !== expectedNonce) return null;
  if (typeof claims.sub !== "string" || claims.sub.length === 0 || claims.sub.length > 255) return null;

  const audiences = Array.isArray(claims.aud) ? claims.aud.map(String) : [String(claims.aud || "")];
  if (
    !audiences.includes(clientId) ||
    (audiences.length > 1 && claims.azp !== clientId) ||
    (claims.azp !== undefined && claims.azp !== clientId)
  ) return null;

  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  if (
    !Number.isSafeInteger(claims.exp) ||
    !Number.isSafeInteger(claims.iat) ||
    claims.exp <= nowSeconds ||
    claims.exp <= claims.iat ||
    claims.iat <= 0 ||
    claims.iat > nowSeconds + 60 ||
    (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > nowSeconds + 30))
  ) return null;

  const telegramUserId = String(claims.id ?? "");
  if (!/^\d+$/.test(telegramUserId) || telegramUserId !== creatorId) return null;

  let jwks = options.jwks;
  if (!jwks) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== "function") return null;
    const response = await fetchImpl(TELEGRAM_LOGIN_JWKS_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    jwks = await response.json();
  }

  if (!jwks || !Array.isArray(jwks.keys)) return null;
  const jwk = jwks.keys.find(key =>
    key &&
    key.kid === header.kid &&
    key.kty === "RSA" &&
    (!key.use || key.use === "sig") &&
    (!key.alg || key.alg === "RS256"),
  );
  if (!jwk) return null;

  try {
    const publicKey = createPublicKey({ key: jwk, format: "jwk" });
    const signedContent = Buffer.from(parts[0] + "." + parts[1]);
    const signature = Buffer.from(parts[2], "base64url");
    if (!verifySignature("RSA-SHA256", signedContent, publicKey, signature)) return null;
  } catch {
    return null;
  }

  return {
    userId: telegramUserId,
    name: typeof claims.name === "string" ? claims.name.slice(0, 120) : "",
    username: typeof claims.preferred_username === "string" ? claims.preferred_username.slice(0, 64) : "",
  };
}
