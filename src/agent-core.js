import { extractModelText } from "./ai-runtime.js";

const DEFAULT_MAX_MODEL_CALLS = 4;
const DEFAULT_MAX_TOOL_CALLS = 4;
const MAX_ARGUMENT_CHARACTERS = 6000;
const MAX_TOOL_RESULT_CHARACTERS = 9000;

function evidenceRequiredError() {
  const error = new Error("Agent could not obtain a successful evidence-tool result before answering the history question");
  error.code = "AGENT_EVIDENCE_REQUIRED";
  return error;
}

function requestAbortedError() {
  const error = new Error("Agent request was cancelled by the client");
  error.code = "AGENT_REQUEST_ABORTED";
  return error;
}

function assertRequestActive(signal) {
  if (signal?.aborted) throw requestAbortedError();
}

function readToolCalls(result) {
  const direct = result?.tool_calls ??
    result?.choices?.[0]?.message?.tool_calls ??
    result?.result?.tool_calls ??
    result?.result?.choices?.[0]?.message?.tool_calls;
  if (Array.isArray(direct) && direct.length) {
    return direct.map((call, index) => ({
      id: String(call?.id || call?.call_id || `agent-call-${index + 1}`),
      name: String(call?.function?.name || call?.name || ""),
      arguments: call?.function?.arguments ?? call?.arguments ?? {},
    }));
  }

  const output = result?.output ?? result?.result?.output;
  if (!Array.isArray(output)) return [];
  return output.filter(item => item?.type === "function_call").map((call, index) => ({
    id: String(call?.call_id || call?.id || `agent-call-${index + 1}`),
    name: String(call?.name || ""),
    arguments: call?.arguments ?? {},
  }));
}

function readFinishReason(result) {
  const choice = result?.choices?.[0] ?? result?.result?.choices?.[0];
  return String(choice?.finish_reason || "").toLowerCase();
}

function incompleteAnswerError() {
  const error = new Error("Agent final answer was truncated by the provider token limit before it could be completed");
  error.code = "AGENT_ANSWER_INCOMPLETE";
  return error;
}

function getRetryDelayMs(error, retryNumber, {
  baseDelayMs = 1_000,
  maxDelayMs = 4_000,
  jitterEnabled = true,
} = {}) {
  const safeBase = Math.max(100, Math.min(10_000, Math.trunc(Number(baseDelayMs)) || 1_000));
  const safeMaximum = Math.max(safeBase, Math.min(30_000, Math.trunc(Number(maxDelayMs)) || 4_000));
  const exponentialDelay = Math.min(safeMaximum, safeBase * (2 ** Math.max(0, retryNumber - 1)));
  const jitterLimit = jitterEnabled ? Math.min(500, Math.floor(exponentialDelay * 0.25)) : 0;
  const jitter = jitterLimit > 0 ? Math.floor(Math.random() * (jitterLimit + 1)) : 0;
  const retryAfterMs = Number(error?.retryAfterMs);
  const providerDelay = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.ceil(retryAfterMs) : 0;
  return Math.max(exponentialDelay + jitter, providerDelay);
}

function parseArguments(value) {
  if (typeof value === "string") {
    if (value.length > MAX_ARGUMENT_CHARACTERS) throw new Error("Аргументы инструмента слишком длинные.");
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("Модель передала некорректные аргументы инструмента.");
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Аргументы инструмента должны быть JSON-объектом.");
  }
  return value;
}

function serializeToolResult(value) {
  let text;
  try {
    text = JSON.stringify(value ?? null);
  } catch {
    text = JSON.stringify({ ok: false, error: "Результат инструмента невозможно сериализовать." });
  }
  if (text.length <= MAX_TOOL_RESULT_CHARACTERS) return text;
  return JSON.stringify({
    truncated: true,
    note: "Результат слишком объёмный. Выполни более узкий поиск или уменьши лимит выборки.",
    preview: text.slice(0, 3500),
  });
}

function assistantMessage(result, calls) {
  const original = result?.choices?.[0]?.message ?? result?.result?.choices?.[0]?.message;
  if (original && Array.isArray(original.tool_calls)) {
    // Keep the provider's complete assistant message, including any Gemini
    // metadata required to continue a function-calling turn.
    return { ...original, role: "assistant" };
  }
  const content = original?.content ?? null;
  return {
    role: "assistant",
    content: typeof content === "string" && content.trim() ? content : null,
    tool_calls: calls.map(call => ({
      id: call.id,
      type: "function",
      function: {
        name: call.name,
        arguments: typeof call.arguments === "string"
          ? call.arguments
          : JSON.stringify(call.arguments ?? {}),
      },
    })),
  };
}

export async function runAgent({
  env,
  messages,
  tools = [],
  executeTool,
  modelRunner,
  stage = "agent",
  maxModelCalls = DEFAULT_MAX_MODEL_CALLS,
  maxToolCalls = DEFAULT_MAX_TOOL_CALLS,
  maxTokens = 700,
  reasoningEffort = "low",
  requireToolCallOnFirstStep = false,
  deadlineAt = null,
  signal = null,
  minToolExecutionBudgetMs = 0,
  maxModelRequestTimeoutMs = 20000,
  maxModelRetries = 0,
  retryBaseDelayMs = 1_000,
  retryMaxDelayMs = 4_000,
  retryJitter = true,
  beforeModelCall = null,
}) {
  if (typeof modelRunner !== "function") throw new TypeError("Agent requires a modelRunner");
  if (typeof executeTool !== "function" && tools.length) throw new TypeError("Agent tools require an executeTool handler");

  const safeModelLimit = Math.max(1, Math.min(18, Math.trunc(maxModelCalls) || DEFAULT_MAX_MODEL_CALLS));
  const requestedToolLimit = Number(maxToolCalls);
  const safeToolLimit = Number.isFinite(requestedToolLimit)
    ? Math.max(0, Math.min(8, Math.trunc(requestedToolLimit)))
    : DEFAULT_MAX_TOOL_CALLS;
  const safeModelTimeout = Math.max(1, Math.min(55000,
    Math.trunc(Number(maxModelRequestTimeoutMs)) || 20000
  ));
  const safeMinToolExecutionBudgetMs = Math.max(0, Math.min(
    50_000,
    Math.trunc(Number(minToolExecutionBudgetMs)) || 0,
  ));
  let modelRetriesRemaining = Math.max(0, Math.min(2, Math.trunc(Number(maxModelRetries)) || 0));
  let modelRetriesUsed = 0;
  const history = (messages || []).map(message => ({ ...message }));
  const toolNames = new Set(tools.map(tool => String(tool.name)));
  const executedTools = [];
  let toolCallsExecuted = 0;
  let successfulToolCalls = 0;
  let toolExecutionWindowClosed = false;
  const answerParts = [];

  let modelCallsAttempted = 0;
  try {
  assertRequestActive(signal);
  for (let modelCall = 0; modelCall < safeModelLimit; modelCall++) {
    assertRequestActive(signal);
    const remainingBeforeHookMs = deadlineAt == null ? null : deadlineAt - Date.now();
    if (remainingBeforeHookMs != null && remainingBeforeHookMs <= 0) {
      throw new Error("Agent task deadline expired");
    }
    modelCallsAttempted += 1;
    await beforeModelCall?.({ modelCall, toolCallsExecuted });
    assertRequestActive(signal);

    // beforeModelCall may be asynchronous; recalculate the absolute deadline
    // after it finishes so the model never receives a stale timeout budget.
    const remainingMs = deadlineAt == null ? null : deadlineAt - Date.now();
    if (remainingMs != null && remainingMs <= 0) {
      throw new Error("Agent task deadline expired");
    }

    const canCallTools = modelCall < safeModelLimit - 1 &&
      toolCallsExecuted < safeToolLimit &&
      !toolExecutionWindowClosed &&
      tools.length > 0;
    const toolChoice = tools.length
      ? (canCallTools ? "auto" : "none")
      : undefined;
    const input = {
      messages: history,
      ...(tools.length ? { tools, tool_choice: toolChoice } : {}),
      max_tokens: maxTokens,
      reasoning_effort: ["minimal", "low", "medium", "high"].includes(reasoningEffort)
        ? reasoningEffort
        : "low",
    };
    if (!canCallTools && modelCall > 0) {
      history.push({
        role: "system",
        content: "Заверши задачу на основании уже полученных данных. Новые инструменты сейчас недоступны. Если доказательств недостаточно, прямо укажи ограничение и не делай неподтверждённых выводов.",
      });
    }
    const modelStage = stage + (modelCall ? "-step-" + (modelCall + 1) : "");
    const initialTimeoutMs = remainingMs == null
      ? safeModelTimeout
      : Math.max(1, Math.min(safeModelTimeout, remainingMs));
    const invokeModel = timeoutMs => modelRunner(env, input, {
      stage: modelStage,
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
    let result;
    let requestTimeoutMs = initialTimeoutMs;
    while (true) {
      try {
        const modelResult = await invokeModel(requestTimeoutMs);
        assertRequestActive(signal);
        if (deadlineAt != null && deadlineAt - Date.now() <= 0) {
          throw new Error("Agent task deadline expired");
        }
        result = modelResult;
        break;
      } catch (error) {
        assertRequestActive(signal);
        const status = Number(error?.status ?? error?.statusCode);
        const quotaExhausted = error?.quotaExhausted === true ||
          /quota|resource[_\s-]*exhausted|billing[^.]{0,40}(?:limit|plan)|exceeded[^.]{0,40}quota|current quota/iu.test(
            String(error?.providerCode || "") + " " + String(error?.errorType || "") + " " + String(error?.message || "")
          );
        const retryable = !quotaExhausted && (
          [408, 500, 502, 503, 504].includes(status) ||
          (status === 429 && Number(error?.retryAfterMs) > 0) ||
          error?.networkDetails?.causeName === "TimeoutError" ||
          error?.name === "GeminiNetworkError" ||
          error?.name === "ZaiNetworkError"
        );
        const retryBudgetMs = deadlineAt == null ? safeModelTimeout : deadlineAt - Date.now();
        const retryNumber = modelRetriesUsed + 1;
        const retryDelayMs = getRetryDelayMs(error, retryNumber, {
          baseDelayMs: retryBaseDelayMs,
          maxDelayMs: retryMaxDelayMs,
          jitterEnabled: retryJitter,
        });
        // Keep at least one second for the next provider request. A provider's
        // Retry-After hint is honored only when it fits inside the original deadline.
        if (!retryable || modelRetriesRemaining <= 0 || retryBudgetMs <= retryDelayMs + 1_000) {
          throw error;
        }

        modelRetriesRemaining--;
        modelRetriesUsed++;
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        assertRequestActive(signal);
        const retryRemainingMs = deadlineAt == null ? safeModelTimeout : deadlineAt - Date.now();
        if (retryRemainingMs <= 1_000) throw error;
        requestTimeoutMs = Math.max(1, Math.min(safeModelTimeout, retryRemainingMs));
      }
    }

    const calls = readToolCalls(result);
    if (!calls.length) {
      if (requireToolCallOnFirstStep && tools.length && successfulToolCalls === 0) {
        throw evidenceRequiredError();
      }
      const text = extractModelText(result);
      if (typeof text !== "string" || !text.trim()) {
        throw new Error("Agent model returned neither a final answer nor a valid tool call");
      }
      const finalChunk = text.trim();
      if (readFinishReason(result) === "length") {
        answerParts.push(finalChunk);
        if (modelCall >= safeModelLimit - 1) throw incompleteAnswerError();
        history.push({ role: "assistant", content: finalChunk });
        history.push({
          role: "user",
          content: "Продолжи ответ строго с того места, где оборвался предыдущий фрагмент. Не повторяй уже изложенное. Сохрани авторов, ссылки на исходные сообщения и цитаты. Не добавляй фактов без подтверждения. Заверши ответ полным предложением.",
        });
        continue;
      }
      return {
        text: [...answerParts, finalChunk].join("\n\n"),
        modelCalls: modelCall + 1,
        toolCalls: toolCallsExecuted,
        modelRetries: modelRetriesUsed,
        toolNames: executedTools,
      };
    }

    history.push(assistantMessage(result, calls));
    for (const call of calls) {
      assertRequestActive(signal);
      if (deadlineAt != null && deadlineAt - Date.now() <= 0) {
        throw new Error("Agent task deadline expired");
      }
      let content;
      if (!toolNames.has(call.name)) {
        content = serializeToolResult({ ok: false, error: "Этот инструмент недоступен." });
      } else if (toolCallsExecuted >= safeToolLimit || modelCall >= safeModelLimit - 1) {
        content = serializeToolResult({ ok: false, error: "Достигнут лимит действий для одного запроса. Сделай вывод только по уже полученным данным." });
      } else if (safeMinToolExecutionBudgetMs > 0 &&
          deadlineAt != null &&
          deadlineAt - Date.now() <= safeMinToolExecutionBudgetMs) {
        toolExecutionWindowClosed = true;
        content = serializeToolResult({
          ok: false,
          error: "Недостаточно времени для безопасного запуска ещё одного инструмента. Заверши ответ по уже полученным данным.",
        });
      } else {
        try {
          const args = parseArguments(call.arguments);
          const value = await executeTool(call.name, args, {
            env, modelCall, toolCallsExecuted, ...(signal ? { signal } : {}),
          });
          assertRequestActive(signal);
          content = serializeToolResult({ ok: true, data: value });
          successfulToolCalls++;
          toolCallsExecuted++;
          executedTools.push(call.name);
        } catch (error) {
          assertRequestActive(signal);
          content = serializeToolResult({
            ok: false,
            error: String(error?.message || "Не удалось выполнить инструмент").slice(0, 240),
          });
          toolCallsExecuted++;
          executedTools.push(call.name);
        }
      }
      history.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content,
      });
    }
  }

    throw new Error("Agent could not produce a final answer within its execution budget");
  } catch (error) {
    if (error && typeof error === "object") {
      try {
        error.agentProgress = {
          partialAnswer: answerParts.join("\n\n").slice(0, 5_000),
          modelCallsAttempted,
          toolCallsExecuted,
          successfulToolCalls,
          toolsUsed: [...executedTools],
        };
      } catch {
        // Preserve the original provider/agent failure if its Error object is immutable.
      }
    }
    throw error;
  }
}

export function extractAgentToolCalls(result) {
  return readToolCalls(result);
}
