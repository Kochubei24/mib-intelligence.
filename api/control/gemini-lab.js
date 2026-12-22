import { CONTROL_SESSION_COOKIE } from "../../src/control-auth.js";
import { verifyStoredControlSession } from "../../src/control-session-store.js";
import { getDatabase } from "../../src/vercel-runtime.js";
import {
  extractModelText,
  extractUsageMetrics,
  formatAIProviderFailure,
  runChatModel,
} from "../../src/ai-runtime.js";
import { buildGeminiLabModelInput } from "../../src/gemini-lab.js";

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

function isSameOrigin(req) {
  const origin = String(req.headers?.origin || "");
  if (!origin) return false;

  const forwardedHost = req.headers?.["x-forwarded-host"] || req.headers?.host || "";
  const requestHost = String(forwardedHost).split(",")[0].trim().toLowerCase();
  const protocol = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  if (!requestHost || protocol !== "https") return false;

  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === requestHost;
  } catch {
    return false;
  }
}

function getCookie(req, name) {
  const cookieHeader = String(req.headers?.cookie || "");
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function readBody(req) {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body);
  throw new Error("invalid_body");
}

export default async function handler(req, res) {
  setSecurityHeaders(res);

  if (process.env.VERCEL_ENV !== "preview") {
    sendJson(res, 404, { ok: false, error: "not_found" });
    return;
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    return;
  }

  if (!isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
    return;
  }

  const contentLength = Number(req.headers?.["content-length"] || 0);
  if (Number.isFinite(contentLength) && contentLength > 48_000) {
    sendJson(res, 413, { ok: false, error: "request_too_large" });
    return;
  }

  const env = process.env;
  if (!env.GEMINI_API_KEY) {
    sendJson(res, 503, { ok: false, error: "Gemini API key is not configured for this Preview." });
    return;
  }
  if (!env.DATABASE_URL || !env.TELEGRAM_BOT_TOKEN || !/^\d+$/.test(String(env.CREATOR_TELEGRAM_ID || "").trim())) {
    sendJson(res, 503, { ok: false, error: "Лаборатория не настроена в этом Preview." });
    return;
  }

  const sessionToken = getCookie(req, CONTROL_SESSION_COOKIE);
  const sessionOptions = {
    botToken: env.TELEGRAM_BOT_TOKEN,
    creatorId: env.CREATOR_TELEGRAM_ID,
  };

  let db;
  let session;
  try {
    db = await getDatabase(env);
    session = await verifyStoredControlSession(db, sessionToken, sessionOptions);
  } catch {
    sendJson(res, 503, { ok: false, error: "Не удалось проверить сессию доступа. Попробуй открыть лабораторию ещё раз." });
    return;
  }

  if (!session) {
    sendJson(res, 401, { ok: false, error: "Сессия Creator не найдена или истекла. Войди через MIB Control Center." });
    return;
  }

  let modelInput;
  try {
    const body = readBody(req);
    modelInput = buildGeminiLabModelInput(body.messages);
  } catch (error) {
    const message = error?.message === "invalid_body"
      ? "Некорректный формат запроса."
      : String(error?.message || "Некорректный диалог.");
    sendJson(res, 400, { ok: false, error: message });
    return;
  }

  const startedAt = Date.now();
  try {
    const result = await runChatModel(env, modelInput, {
      provider: "gemini",
      stage: "gemini-high-lab",
      timeoutMs: 55_000,
    });
    const answer = extractModelText(result);
    if (!answer || typeof answer !== "string" || !answer.trim()) {
      sendJson(res, 502, { ok: false, error: "Gemini вернул пустой ответ." });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      answer: answer.trim().slice(0, 12_000),
      provider: "Gemini",
      reasoningEffort: "high",
      durationMs: Math.max(0, Date.now() - startedAt),
      usage: extractUsageMetrics(result),
    });
  } catch (error) {
    console.error("[MIB Gemini Lab] Inference failed", JSON.stringify({
      status: Number(error?.status) || null,
      providerCode: String(error?.providerCode || "").slice(0, 80),
      durationMs: Math.max(0, Date.now() - startedAt),
    }));
    sendJson(res, 502, {
      ok: false,
      error: formatAIProviderFailure(error, { isCreator: true }),
    });
  }
}
