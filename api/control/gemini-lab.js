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
  res.setHeader("Vary", "Origin");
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

  if (req.method === "GET") {
    if (!process.env.GEMINI_API_KEY) {
      sendJson(res, 503, { ok: false, error: "GEMINI_API_KEY отсутствует в настройках этого Preview." });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      provider: "Gemini",
      reasoningEffort: "high",
      access: "vercel-preview-protected",
    });
    return;
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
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
    sendJson(res, 503, { ok: false, error: "GEMINI_API_KEY отсутствует в настройках этого Preview." });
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
