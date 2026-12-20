import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const CONTROL_SESSION_COOKIE = "mib_control_session";
export const CONTROL_SESSION_TTL_SECONDS = 8 * 60 * 60;
export const TELEGRAM_INIT_DATA_MAX_AGE_SECONDS = 10 * 60;

function isTimingSafeMatch(expected, supplied) {
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function deriveSessionKey(botToken) {
  return createHmac("sha256", botToken).update("MIB_CONTROL_SESSION_V1").digest();
}

export function verifyTelegramInitData(rawInitData, options = {}) {
  const botToken = String(options.botToken || "");
  const creatorId = String(options.creatorId || "").trim();
  if (!botToken || !/^\d+$/.test(creatorId)) return null;
  if (typeof rawInitData !== "string" || rawInitData.length === 0 || rawInitData.length > 8192) return null;

  let params;
  try {
    params = new URLSearchParams(rawInitData);
  } catch {
    return null;
  }

  const entries = [...params.entries()];
  const seen = new Set();
  for (const [key] of entries) {
    if (seen.has(key)) return null;
    seen.add(key);
  }

  const suppliedHash = params.get("hash");
  if (!suppliedHash || !/^[a-f0-9]{64}$/i.test(suppliedHash)) return null;

  const dataCheckString = entries
    .filter(([key]) => key !== "hash")
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => key + "=" + value)
    .join("\n");

  const secretKey = createHmac("sha256", botToken).update("WebAppData").digest();
  const expectedHash = createHmac("sha256", secretKey).update(dataCheckString).digest();
  const receivedHash = Buffer.from(suppliedHash, "hex");
  if (!isTimingSafeMatch(expectedHash, receivedHash)) return null;

  const authDate = Number(params.get("auth_date"));
  if (!Number.isSafeInteger(authDate) || authDate <= 0) return null;

  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  const maxAgeSeconds = Number.isSafeInteger(options.maxAgeSeconds)
    ? options.maxAgeSeconds
    : TELEGRAM_INIT_DATA_MAX_AGE_SECONDS;
  if (authDate > nowSeconds + 30 || nowSeconds - authDate > maxAgeSeconds) return null;

  let user;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }

  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) return null;
  if (String(user.id) !== creatorId) return null;

  const chatType = params.get("chat_type");
  if (chatType && chatType !== "private") return null;

  return {
    userId: String(user.id),
    authDate,
    firstName: typeof user.first_name === "string" ? user.first_name.slice(0, 64) : "",
  };
}

export function createControlSessionForUser(userId, options = {}) {
  const botToken = String(options.botToken || "");
  const creatorId = String(options.creatorId || "").trim();
  const normalizedUserId = String(userId || "");
  if (!botToken || !/^\d+$/.test(creatorId) || normalizedUserId !== creatorId) return null;

  const issuedAt = Math.floor((options.now ?? Date.now()) / 1000);
  const payload = {
    sub: normalizedUserId,
    iat: issuedAt,
    exp: issuedAt + CONTROL_SESSION_TTL_SECONDS,
    nonce: randomBytes(16).toString("base64url"),
    sid: randomUUID(),
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", deriveSessionKey(botToken))
    .update(encodedPayload)
    .digest("base64url");

  return {
    token: encodedPayload + "." + signature,
    expiresAt: payload.exp,
    sessionId: payload.sid,
  };
}

export function createControlSession(rawInitData, options = {}) {
  const verified = verifyTelegramInitData(rawInitData, options);
  if (!verified) return null;
  return createControlSessionForUser(verified.userId, options);
}

export function verifyControlSession(token, options = {}) {
  const botToken = String(options.botToken || "");
  const creatorId = String(options.creatorId || "").trim();
  if (!botToken || !/^\d+$/.test(creatorId) || typeof token !== "string" || token.length > 2048) return null;

  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;

  const expectedSignature = createHmac("sha256", deriveSessionKey(botToken))
    .update(parts[0])
    .digest();
  const suppliedSignature = Buffer.from(parts[1], "base64url");
  if (!isTimingSafeMatch(expectedSignature, suppliedSignature)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    return null;
  }

  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  if (
    !payload ||
    payload.sub !== creatorId ||
    !Number.isSafeInteger(payload.iat) ||
    !Number.isSafeInteger(payload.exp) ||
    payload.exp <= nowSeconds ||
    payload.iat > nowSeconds + 30 ||
    payload.exp - payload.iat !== CONTROL_SESSION_TTL_SECONDS ||
    typeof payload.nonce !== "string" ||
    payload.nonce.length < 16 ||
    typeof payload.sid !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.sid)
  ) return null;

  return { userId: payload.sub, expiresAt: payload.exp, sessionId: payload.sid };
}
