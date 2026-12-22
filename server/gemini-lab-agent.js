import { defineHandler } from "nitro";
import { runAgent } from "../src/agent-core.js";
import { createChatAgentTools } from "../src/agent-tools.js";
import {
  extractUsageMetrics,
  formatAIProviderFailure,
  runChatModel,
} from "../src/ai-runtime.js";
import { shortenAtNaturalBoundary } from "../src/conversation-personality.js";
import {
  buildGeminiLabSystemPrompt,
  normalizeGeminiLabMessages,
  GEMINI_LAB_MAX_MESSAGES,
  GEMINI_LAB_REPLY_CHARACTER_LIMIT,
} from "../src/gemini-lab-agent.js";
import { getReadOnlyLabDatabase } from "../src/read-only-lab-db.js";

const LAB_BRANCH = "feat/gemini-high-lab";
const REQUEST_BUDGET_MS = 170_000;
const MODEL_TIMEOUT_MS = 60_000;
const MAX_MODEL_CALLS = 12;
const MAX_TOOL_CALLS = 9;
const MAX_OUTPUT_TOKENS = 2_100;
const CHAT_ID = "-1003730904025";

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, private",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "vary": "Origin",
      ...headers,
    },
  });
}

function isLabPreview(env) {
  return Boolean(
    env?.VERCEL_ENV === "preview" &&
    env?.VERCEL_GIT_COMMIT_REF === LAB_BRANCH &&
    env?.AGENT_LAB_ENABLED === "1" &&
    env?.DB_READ_ONLY === "1"
  );
}

function isSameOrigin(request) {
  const origin = String(request.headers.get("origin") || "");
  if (!origin) return false;
  const forwardedHost = String(
    request.headers.get("x-forwarded-host") ||
    request.headers.get("host") ||
    ""
  ).split(",")[0].trim().toLowerCase();
  const protocol = String(request.headers.get("x-forwarded-proto") || "")
    .split(",")[0].trim().toLowerCase();
  if (!forwardedHost || protocol !== "https") return false;

  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === forwardedHost;
  } catch {
    return false;
  }
}

function getGroupStats(db) {
  return db.prepare(
    "SELECT c.chat_id::text AS chat_id, c.title, c.chat_type, " +
    "COUNT(m.message_id)::integer AS message_count, " +
    "COUNT(DISTINCT m.user_id) FILTER (WHERE m.sender_type = 'user')::integer AS participant_count, " +
    "MIN(m.message_date) AS first_message_at, MAX(m.message_date) AS last_message_at, " +
    "COALESCE(MAX(m.message_id), 0)::text AS latest_message_id " +
    "FROM chats AS c LEFT JOIN messages AS m ON m.chat_id = c.chat_id " +
    "WHERE c.chat_id = ? GROUP BY c.chat_id, c.title, c.chat_type"
  ).bind(CHAT_ID).first();
}

function isArc2Chat(chat) {
  return Boolean(
    chat &&
    String(chat.chat_id) === CHAT_ID &&
    String(chat.title || "").trim() === "Arc2" &&
    String(chat.chat_type || "") === "supergroup"
  );
}

function sumUsage(total, result) {
  const usage = extractUsageMetrics(result);
  if (!usage) return;
  for (const key of ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens"]) {
    if (Number.isFinite(usage[key])) total[key] += usage[key];
  }
  total.available = true;
}

export default defineHandler(async event => {
  const request = event.req;
  const env = process.env;

  if (!isLabPreview(env)) {
    return json(404, { ok: false, error: "not_found" });
  }

  if (request.method !== "GET" && request.method !== "POST") {
    return json(405, { ok: false, error: "method_not_allowed" }, { allow: "GET, POST" });
  }

  if (!env.GEMINI_API_KEY || !env.DATABASE_URL || env.AGENT_LAB_CHAT_ID !== CHAT_ID) {
    return json(503, {
      ok: false,
      error: "lab_not_configured",
      message: "Gemini или read-only подключение Arc2 не настроено для этой Preview-ветки.",
    });
  }

  let db;
  let chat;
  try {
    db = await getReadOnlyLabDatabase(env);
    chat = await getGroupStats(db);
  } catch (error) {
    console.error("[MIB Gemini Lab] Read-only Arc2 connection failed", JSON.stringify({
      name: String(error?.name || "Error").slice(0, 80),
      message: String(error?.message || error).slice(0, 200),
    }));
    return json(503, {
      ok: false,
      error: "arc2_read_only_unavailable",
      message: "Не удалось открыть read-only подключение к Arc2.",
    });
  }

  if (!isArc2Chat(chat)) {
    return json(503, {
      ok: false,
      error: "arc2_chat_mismatch",
      message: "Подключённая база не подтвердила группу Arc2.",
    });
  }

  const group = {
    title: String(chat.title),
    chatType: String(chat.chat_type),
    messageCount: Number(chat.message_count || 0),
    participantCount: Number(chat.participant_count || 0),
    firstMessageAt: chat.first_message_at,
    lastMessageAt: chat.last_message_at,
  };

  if (request.method === "GET") {
    return json(200, {
      ok: true,
      provider: "Gemini",
      reasoningEffort: "high",
      agent: "MIB Research Agent",
      access: "vercel-preview-sso",
      database: {
        name: "Arc2",
        mode: "read-only",
        ...group,
      },
      limits: {
        modelCalls: MAX_MODEL_CALLS,
        toolCalls: MAX_TOOL_CALLS,
        outputTokensPerModelCall: MAX_OUTPUT_TOKENS,
        contextMessages: GEMINI_LAB_MAX_MESSAGES - 1,
        requestSeconds: Math.round(REQUEST_BUDGET_MS / 1000),\n        functionMaxDurationSeconds: 180,
        modelTimeoutSeconds: Math.round(MODEL_TIMEOUT_MS / 1000),
      },
      tools: [
        "search_chat_messages",
        "get_chat_message_contexts",
        "get_chat_message_context",
        "count_chat_participants",
        "get_chat_pair_interactions",
        "get_chat_participant_profile",
      ],
    });
  }

  if (!isSameOrigin(request)) {
    return json(403, { ok: false, error: "forbidden" });
  }

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(contentLength) && contentLength > 100_000) {
    return json(413, { ok: false, error: "request_too_large" });
  }

  let messages;
  try {
    const body = await request.json();
    messages = normalizeGeminiLabMessages(body?.messages);
  } catch (error) {
    return json(400, {
      ok: false,
      error: "invalid_request",
      message: String(error?.message || "Некорректный запрос.").slice(0, 220),
    });
  }

  if (request.signal?.aborted) {
    return json(499, { ok: false, error: "request_cancelled" });
  }

  const latestId = BigInt(chat.latest_message_id || "0");
  const currentMessageId = Number(latestId + 1n);
  if (!Number.isSafeInteger(currentMessageId)) {
    return json(500, { ok: false, error: "message_id_out_of_range" });
  }

  const toolset = createChatAgentTools({
    db,
    chatId: CHAT_ID,
    currentMessageId,
  });
  const allowedTools = new Set([
    "search_chat_messages",
    "get_chat_message_contexts",
    "get_chat_message_context",
    "count_chat_participants",
    "get_chat_pair_interactions",
    "get_chat_participant_profile",
  ]);
  const tools = toolset.tools.filter(tool => allowedTools.has(tool.name));
  const usage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    available: false,
  };
  let providerRequests = 0;
  const startedAt = Date.now();
  const deadlineAt = startedAt + REQUEST_BUDGET_MS;

  try {
    const result = await runAgent({
      env,
      messages: [
        { role: "system", content: buildGeminiLabSystemPrompt(chat) },
        ...messages,
      ],
      tools,
      executeTool: (name, args, metadata) => {
        if (!allowedTools.has(name)) {
          throw new Error("Этот инструмент недоступен в лаборатории.");
        }
        if (metadata?.signal?.aborted || request.signal?.aborted) {
          const error = new Error("Запрос отменён пользователем.");
          error.code = "AGENT_REQUEST_ABORTED";
          throw error;
        }
        return toolset.execute(name, args, metadata);
      },
      modelRunner: async (modelEnv, input, options) => {
        providerRequests += 1;
        const response = await runChatModel(modelEnv, input, {
          stage: String(options?.stage || "gemini-high-lab-agent"),
          timeoutMs: Math.max(1, Math.min(MODEL_TIMEOUT_MS, Number(options?.timeoutMs) || MODEL_TIMEOUT_MS)),
          signal: options?.signal || request.signal,
        });
        sumUsage(usage, response);
        return response;
      },
      stage: "gemini-high-lab-agent",
      maxModelCalls: MAX_MODEL_CALLS,
      maxToolCalls: MAX_TOOL_CALLS,
      maxTokens: MAX_OUTPUT_TOKENS,
      reasoningEffort: "high",
      maxModelRequestTimeoutMs: MODEL_TIMEOUT_MS,
      maxModelRetries: 2,
      minToolExecutionBudgetMs: 4_000,
      deadlineAt,
      signal: request.signal,
    });

    if (request.signal?.aborted) {
      return json(499, { ok: false, error: "request_cancelled" });
    }

    return json(200, {
      ok: true,
      answer: shortenAtNaturalBoundary(result.text, GEMINI_LAB_REPLY_CHARACTER_LIMIT),
      agent: "MIB Research Agent",
      provider: "Gemini",
      reasoningEffort: "high",
      durationMs: Math.max(0, Date.now() - startedAt),
      modelCalls: result.modelCalls,
      providerRequests,
      modelRetries: result.modelRetries,
      toolCalls: result.toolCalls,
      toolsUsed: result.toolNames,
      usage,
      group,
      limits: {
        modelCalls: MAX_MODEL_CALLS,
        toolCalls: MAX_TOOL_CALLS,
        outputTokensPerModelCall: MAX_OUTPUT_TOKENS,
        contextMessages: GEMINI_LAB_MAX_MESSAGES - 1,
        requestSeconds: Math.round(REQUEST_BUDGET_MS / 1000),
        functionMaxDurationSeconds: 180,
      },
    });
  } catch (error) {
    const progress = error?.agentProgress || null;
    if (error?.code === "AGENT_REQUEST_ABORTED" || request.signal?.aborted) {
      return json(499, {
        ok: false,
        error: "request_cancelled",
        progress,
      });
    }
    if (error?.code === "AGENT_ANSWER_INCOMPLETE") {
      return json(422, {
        ok: false,
        error: "answer_incomplete",
        message: "Gemini оборвал ответ по лимиту выходных токенов. Неполный текст не буду выдавать за готовый.",
        progress,
      });
    }
    console.error("[MIB Gemini Lab] Agent request failed", JSON.stringify({
      status: Number(error?.status) || null,
      providerCode: String(error?.providerCode || "").slice(0, 80),
      providerRequests,
      progress,
      durationMs: Math.max(0, Date.now() - startedAt),
    }));
    return json(502, {
      ok: false,
      error: error?.code || "agent_request_failed",
      message: formatAIProviderFailure(error, { isCreator: true }),
      progress,
      providerRequests,
      usage,
    });
  }
});
