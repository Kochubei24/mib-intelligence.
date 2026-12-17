const PRIMARY_MODEL = "@cf/openai/gpt-oss-120b";
const FALLBACK_MODEL = "@cf/openai/gpt-oss-20b";
const GROQ_MODEL = "openai/gpt-oss-120b";
const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";

function numericCode(value) {
  if (value === undefined || value === null || value === "") return null;
  const match = String(value).match(/\b(\d{3,5})\b/);
  return match ? Number(match[1]) : null;
}

export function getWorkersAIErrorCode(error) {
  const values = [error?.code, error?.error?.code, error?.cause?.code, error?.primaryError?.code, error?.fallbackError?.code, error?.message, error?.cause?.message, error?.primaryError?.message, error?.fallbackError?.message];
  for (const value of values) { const code = numericCode(value); if (code !== null) return code; }
  return null;
}

export function classifyWorkersAIFailure(error) {
  const code = getWorkersAIErrorCode(error);
  const status = Number(error?.status ?? error?.statusCode ?? error?.cause?.status);
  if (code === 3036 || code === 4006) return "daily_quota";
  if (code === 3040) return "capacity";
  if (code === 3007 || code === 3008 || status === 408) return "timeout";
  if (code === 5035) return "paid_plan_required";
  if (code === 5007 || code === 3042 || code === 5028 || code === 8000) return "model_unavailable";
  if (Number.isFinite(status) && status >= 500) return "provider_error";
  return "unknown";
}

function shouldFallback(error) {
  const kind = classifyWorkersAIFailure(error);
  return kind === "capacity" || kind === "timeout" || kind === "provider_error";
}

function safeErrorDetails(error) {
  return { name: String(error?.name || "Error").slice(0, 80), code: getWorkersAIErrorCode(error), status: Number(error?.status ?? error?.statusCode) || null, message: String(error?.message || error || "Unknown error").slice(0, 240) };
}

function toGroqTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  return tools.map(tool => tool?.type === "function" ? tool : ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

async function runGroqModel(env, input, stage) {
  if (!env?.GROQ_API_KEY) throw new Error("Groq API key is not configured");
  const body = { ...input, model: GROQ_MODEL, stream: false };
  if (Array.isArray(input.tools)) body.tools = toGroqTools(input.tools);
  const response = await fetch(GROQ_ENDPOINT, {
    method: "POST",
    headers: {
      "authorization": `Bearer ${env.GROQ_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload?.error?.message || payload?.message || `HTTP ${response.status}`;
    const error = new Error(`Groq inference failed: ${detail}`);
    error.name = "GroqInferenceError";
    error.status = response.status;
    error.code = payload?.error?.code ?? null;
    throw error;
  }
  console.info("[MIB AI] Groq provider used", JSON.stringify({ stage, model: GROQ_MODEL }));
  return payload;
}

export async function runChatModel(env, input, options = {}) {
  const stage = String(options.stage || "chat");
  if (!env?.AI || typeof env.AI.run !== "function") {
    if (env?.GROQ_API_KEY && options.allowFallback !== false) return runGroqModel(env, input, stage);
    throw new Error("Workers AI binding is unavailable and Groq is not configured");
  }
  try {
    return await env.AI.run(PRIMARY_MODEL, input);
  } catch (primaryError) {
    const primaryKind = classifyWorkersAIFailure(primaryError);
    console.error("[MIB AI] primary inference failed", JSON.stringify({ stage, model: PRIMARY_MODEL, failure: primaryKind, ...safeErrorDetails(primaryError) }));
    if (options.allowFallback === false) throw primaryError;

    if (primaryKind === "daily_quota") {
      if (env?.GROQ_API_KEY) return runGroqModel(env, input, stage);
      throw primaryError;
    }

    if (primaryKind === "model_unavailable" && env?.GROQ_API_KEY) return runGroqModel(env, input, stage);

    if (shouldFallback(primaryError)) {
      try {
        const result = await env.AI.run(FALLBACK_MODEL, input);
        console.warn("[MIB AI] fallback model used", JSON.stringify({ stage, primaryModel: PRIMARY_MODEL, fallbackModel: FALLBACK_MODEL, primaryFailure: primaryKind }));
        return result;
      } catch (fallbackError) {
        console.error("[MIB AI] fallback inference failed", JSON.stringify({ stage, model: FALLBACK_MODEL, failure: classifyWorkersAIFailure(fallbackError), ...safeErrorDetails(fallbackError) }));
        if (env?.GROQ_API_KEY) return runGroqModel(env, input, stage);
        const combined = new Error("Both Workers AI models failed");
        combined.name = "WorkersAIUnavailableError";
        combined.primaryError = primaryError;
        combined.fallbackError = fallbackError;
        combined.cause = fallbackError;
        throw combined;
      }
    }
    throw primaryError;
  }
}

export function extractModelText(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return null;
  const direct = result.response ?? result.output_text ?? result.choices?.[0]?.message?.content ?? result.result?.response ?? result.result?.output_text ?? result.result?.choices?.[0]?.message?.content;
  if (typeof direct === "string" && direct.trim()) return direct;
  const output = result.output ?? result.result?.output;
  if (Array.isArray(output)) {
    const parts = output.flatMap(item => item?.type === "message" && Array.isArray(item.content) ? item.content.filter(part => (part?.type === "output_text" || part?.type === "text") && typeof part.text === "string").map(part => part.text) : []);
    if (parts.length) return parts.join("\n");
  }
  return null;
}

export function formatWorkersAIFailure(error, options = {}) {
  const kind = classifyWorkersAIFailure(error);
  const suffix = options.isCreator ? " (диагностика: " + kind + ", код " + (getWorkersAIErrorCode(error) ?? "не определён") + ")." : "";
  const messages = {
    daily_quota: "Сегодня исчерпан бесплатный лимит нейросети. Я смогу снова отвечать после восстановления доступа к вычислениям.",
    capacity: "Сейчас обе доступные модели перегружены. Попробуй написать мне немного позже.",
    timeout: "Нейросеть не успела подготовить ответ. Попробуй повторить сообщение.",
    paid_plan_required: "Провайдер отклонил запрос из-за ограничений тарифного плана.",
    model_unavailable: "Основная модель сейчас недоступна, а резервная не смогла принять запрос.",
    provider_error: "Сервис нейросети временно вернул ошибку.",
    unknown: "Не удалось получить ответ от нейросети. Попробуй ещё раз немного позже.",
  };
  return messages[kind] + suffix;
}