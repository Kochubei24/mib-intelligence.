import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../../src/control-auth.js";
import { verifyStoredControlSession } from "../../../src/control-session-store.js";
import { getDatabase } from "../../../src/vercel-runtime.js";
import { normalizeCreatorReaction } from "../../../src/message-reactions.js";

const MAX_BODY_BYTES = 8_000;
const MAX_MESSAGE_ID = 2_147_483_647;
const MIN_CHAT_ID = -(2n ** 63n);

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function setSecurityHeaders(res) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Vary", "Cookie, Origin");
}

function getCookie(req, name) {
  for (const part of String(req.headers?.cookie || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function isSameOrigin(req) {
  const origin = String(req.headers?.origin || "");
  const hostHeader = req.headers?.["x-forwarded-host"] || req.headers?.host || "";
  const protocol = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const host = String(hostHeader).split(",")[0].trim().toLowerCase();
  if (!origin || !host || protocol !== "https") return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function normalizeChatId(value) {
  const text = String(value ?? "").trim();
  if (!/^-\d{1,19}$/.test(text)) return null;
  try {
    const id = BigInt(text);
    return id < 0n && id >= MIN_CHAT_ID ? id.toString() : null;
  } catch {
    return null;
  }
}

function normalizeMessageId(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,10}$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 && number <= MAX_MESSAGE_ID
    ? { text, number }
    : null;
}

function readBody(req) {
  const length = Number(req.headers?.["content-length"]);
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    const encoded = JSON.stringify(req.body);
    return Buffer.byteLength(encoded, "utf8") <= MAX_BODY_BYTES ? req.body : null;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function telegramReactionError(description) {
  const text = String(description || "").toLowerCase();
  if (
    text.includes("reaction") &&
    (text.includes("not allowed") || text.includes("not available") || text.includes("invalid"))
  ) return "reaction_not_available";
  if (text.includes("message to react") || text.includes("can't be reacted") || text.includes("cannot be reacted")) {
    return "message_cannot_be_reacted";
  }
  return "telegram_api_unavailable";
}

export default async function handler(req, res) {
  setSecurityHeaders(res);
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }
  if (!isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
    return;
  }

  const env = process.env;
  if (!env.DATABASE_URL || !env.TELEGRAM_BOT_TOKEN ||
      !/^\d+$/.test(String(env.CREATOR_TELEGRAM_ID || "").trim())) {
    sendJson(res, 503, { ok: false, error: "control_unavailable" });
    return;
  }

  const token = getCookie(req, CONTROL_SESSION_COOKIE);
  const sessionOptions = { botToken: env.TELEGRAM_BOT_TOKEN, creatorId: env.CREATOR_TELEGRAM_ID };
  if (!verifyControlSession(token, sessionOptions)) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  let db;
  let session;
  try {
    db = await getDatabase(env);
    session = await verifyStoredControlSession(db, token, sessionOptions);
  } catch {
    sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
    return;
  }
  if (!session) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  const body = readBody(req);
  const chatId = normalizeChatId(body?.chatId);
  const messageId = normalizeMessageId(body?.messageId);
  const normalizedReaction = body && Object.prototype.hasOwnProperty.call(body, "emoji")
    ? normalizeCreatorReaction(body.emoji)
    : { valid: false, emoji: null };
  if (!chatId || !messageId || !normalizedReaction.valid) {
    sendJson(res, 400, { ok: false, error: "invalid_reaction_request" });
    return;
  }

  try {
    const target = await db.prepare(
      "SELECT message.message_id FROM messages AS message " +
      "JOIN authorized_chats AS authorized ON authorized.chat_id = message.chat_id " +
      "WHERE message.chat_id = ? AND message.message_id = ?::bigint LIMIT 1"
    ).bind(chatId, messageId.text).first();
    if (!target) {
      sendJson(res, 404, { ok: false, error: "message_not_found" });
      return;
    }

    const reaction = normalizedReaction.emoji
      ? [{ type: "emoji", emoji: normalizedReaction.emoji }]
      : [];
    let telegramResult;
    try {
      const response = await fetch(
        "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setMessageReaction",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            message_id: messageId.number,
            reaction,
          }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      telegramResult = await response.json().catch(() => null);
      if (!response.ok || telegramResult?.ok !== true || telegramResult?.result !== true) {
        const reason = telegramReactionError(telegramResult?.description);
        sendJson(res, reason === "telegram_api_unavailable" ? 502 : 409, {
          ok: false,
          error: reason,
        });
        return;
      }
    } catch (error) {
      console.error("[MIB] Creator message reaction request failed:", error);
      sendJson(res, 503, { ok: false, error: "reaction_delivery_uncertain" });
      return;
    }

    await db.transaction(async tx => {
      await tx.prepare(
        "UPDATE messages SET bot_reaction_emoji = ? WHERE chat_id = ? AND message_id = ?::bigint"
      ).bind(normalizedReaction.emoji, chatId, messageId.text).run();
      await tx.prepare(
        "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
        "VALUES (?, ?, ?, ?::jsonb)"
      ).bind(
        session.userId,
        chatId,
        normalizedReaction.emoji ? "manual_message_reaction_set" : "manual_message_reaction_cleared",
        JSON.stringify({ messageId: messageId.text, emoji: normalizedReaction.emoji }),
      ).run();
    });

    sendJson(res, 200, { ok: true, messageId: messageId.text, reaction: normalizedReaction.emoji });
  } catch (error) {
    console.error("[MIB] Creator message reaction persistence failed:", error);
    sendJson(res, 503, { ok: false, error: "reaction_persistence_unavailable" });
  }
}
