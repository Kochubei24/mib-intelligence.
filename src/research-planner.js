import { extractModelText, extractUsageMetrics } from "./ai-runtime.js";

const MAX_ASPECTS = 8;
const MAX_SEARCH_TERMS = 6;
const MAX_ACCEPTANCE_CRITERIA = 5;
const MAX_PLAN_TEXT = 320;

const TASK_TYPES = new Set([
  "history_research",
  "fact_lookup",
  "summarization",
  "comparison",
  "chronology",
  "calculation",
  "explanation",
  "decision_support",
  "other",
]);

const SYSTEM_PROMPT = [
  "Ты — универсальный планировщик исследовательских задач MIB.",
  "Преобразуй исходный запрос в компактный, проверяемый план исследования по сохранённой истории чата.",
  "Не отвечай на вопрос и не выдумывай факты. Создай только план, который направит поиск и последующую проверку.",
  "Самостоятельно определи тип задачи и необходимые аспекты. Не используй фиксированный список категорий как обязательный шаблон: создавай аспекты из фактических требований пользователя.",
  "Сохраняй все самостоятельные требования пользователя. Не объединяй разные вопросы, критерии или объекты сравнения в один аспект.",
  "Для каждого аспекта предложи несколько коротких поисковых формулировок: используй разговорные варианты, синонимы, альтернативные названия, названия сущностей и возможные способы выражения той же мысли. Не ограничивайся повторением слов из вопроса.",
  "Критерии завершения должны быть проверяемыми: что именно нужно найти, сравнить, посчитать или подтвердить. Не требуй второй источник там, где источник по природе может быть единственным, например точная команда или уникальное заявление автора.",
  "Различай факты, предложения, вопросы, личные мнения, предположения, шутки и решения. Учитывай временные рамки и ограничения, если они названы.",
  "Если в запросе есть нумерованный или маркированный список обязательных пунктов, каждый пункт должен сохраниться отдельным аспектом в исходном порядке.",
  "Не создавай лишние аспекты вроде стоимости, авторов или рисков, если это не относится к запросу. Не приписывай проектам, людям или сообщениям отношения, которых нет в запросе.",
  "Инструменты ограничены чтением истории текущей группы. Не планируй веб-поиск, внешние API, запись данных или инструменты, которых нет.",
  "Верни только корректный JSON без Markdown: { \"task_type\": \"history_research|fact_lookup|summarization|comparison|chronology|calculation|explanation|decision_support|other\", \"goal\": \"...\", \"response_language\": \"...\", \"aspects\": [{ \"label\": \"...\", \"focus\": \"...\", \"search_terms\": [\"...\"], \"acceptance_criteria\": [\"...\"] }], \"global_requirements\": [\"...\"], \"uncertainties_to_report\": [\"...\"] }",
  "Создай от одного до восьми аспектов. Для каждого аспекта укажи от двух до шести поисковых формулировок и от одного до пяти критериев завершения.",
].join(" ");

export function detectResponseLanguage(value) {
  const text = String(value || "");
  const ukrainian = (text.match(/[іїєґ]/giu) || []).length;
  const cyrillic = (text.match(/[\p{Script=Cyrillic}]/gu) || []).length;
  const latin = (text.match(/[\p{Script=Latin}]/gu) || []).length;
  if (ukrainian >= 2) return "uk";
  if (cyrillic > latin) return "ru";
  if (latin > 0) return "en";
  return "ru";
}

function normalizeLanguage(value, fallback = "ru") {
  const language = String(value || "").trim().toLocaleLowerCase("en");
  if (/^(?:uk|ukr|ukrainian)(?:[-_].*)?$/u.test(language)) return "uk";
  if (/^(?:en|eng|english)(?:[-_].*)?$/u.test(language)) return "en";
  if (/^(?:ru|rus|russian)(?:[-_].*)?$/u.test(language)) return "ru";
  return fallback;
}

function defaultCompletionCriterion(language) {
  if (language === "uk") {
    return "Підтвердити цей аспект релевантними вихідними повідомленнями або прямо пояснити, чому відповідь не встановлена.";
  }
  if (language === "en") {
    return "Support this aspect with relevant source messages or explicitly state why the answer could not be established.";
  }
  return "Подтвердить этот аспект релевантными исходными сообщениями или явно указать, почему ответ не установлен.";
}

function cleanText(value, maximum = MAX_PLAN_TEXT) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maximum);
}

function cleanStringArray(value, maximumItems, maximumLength = 100) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of value) {
    const item = cleanText(raw, maximumLength);
    const key = item.toLocaleLowerCase("ru");
    if (item.length < 2 || seen.has(key)) continue;
    seen.add(key);
    result.push(item);
    if (result.length >= maximumItems) break;
  }
  return result;
}

function parseJsonObject(value) {
  const source = String(value ?? "").trim();
  if (!source) return null;
  const unfenced = source
    .replace(/^\x60{3}(?:json)?\s*/iu, "")
    .replace(/\s*\x60{3}$/u, "")
    .trim();
  try {
    const parsed = JSON.parse(unfenced);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const first = unfenced.indexOf("{");
    const last = unfenced.lastIndexOf("}");
    if (first < 0 || last <= first) return null;
    try {
      const parsed = JSON.parse(unfenced.slice(first, last + 1));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

export function extractResearchScope(value) {
  const source = String(value || "").trim();
  const marker = /(?:^|\n)\s*(?:требования|requirements)\s*:\s*/iu.exec(source);
  if (!marker) return source;
  const scope = source.slice(0, marker.index).trim();
  return scope || source;
}

function fallbackAspect(aspect, index, language = "ru", limits = {}) {
  const maxTerms = Math.max(1, Math.min(MAX_SEARCH_TERMS, Math.trunc(Number(limits.maxSearchTerms)) || MAX_SEARCH_TERMS));
  const maxCriteria = Math.max(1, Math.min(MAX_ACCEPTANCE_CRITERIA, Math.trunc(Number(limits.maxAcceptanceCriteria)) || MAX_ACCEPTANCE_CRITERIA));
  const label = cleanText(aspect?.label || aspect?.title || ("Аспект " + (index + 1)), 110);
  const focus = cleanText(aspect?.focus || label, 220);
  const terms = cleanStringArray(aspect?.searchTerms, maxTerms);
  const criteria = cleanStringArray(aspect?.acceptanceCriteria, maxCriteria, 180);
  return {
    id: String(aspect?.id || ("aspect_" + (index + 1))),
    label,
    focus,
    searchTerms: terms.length ? terms : [focus],
    acceptanceCriteria: criteria.length ? criteria : [defaultCompletionCriterion(language)],
  };
}

export function buildFallbackResearchPlan(question, fallbackAspects = [], limits = {}) {
  const source = cleanText(extractResearchScope(question), 2_000);
  const responseLanguage = detectResponseLanguage(source);
  const maxAspects = Math.max(1, Math.min(MAX_ASPECTS, Math.trunc(Number(limits.maxAspects)) || MAX_ASPECTS));
  const maxTerms = Math.max(1, Math.min(MAX_SEARCH_TERMS, Math.trunc(Number(limits.maxSearchTerms)) || MAX_SEARCH_TERMS));
  const aspects = (Array.isArray(fallbackAspects) ? fallbackAspects : [])
    .slice(0, maxAspects)
    .map((aspect, index) => fallbackAspect(aspect, index, responseLanguage, limits));
  if (!aspects.length) {
    aspects.push({
      id: "scope",
      label: "Основной вопрос",
      focus: source || "Исследовать исходный запрос пользователя",
      searchTerms: source ? [source.slice(0, Math.min(100, limits.maxQueryLength || 100))].slice(0, maxTerms) : ["основной вопрос"],
      acceptanceCriteria: [defaultCompletionCriterion(responseLanguage)],
    });
  }
  return {
    taskType: "history_research",
    goal: source,
    responseLanguage,
    aspects,
    globalRequirements: [
      "Не выдавать отсутствие совпадений по буквальному запросу за доказательство отсутствия обсуждения.",
      "Разделять исходные факты, мнения, предположения и выводы.",
      "Подтверждать существенные утверждения исходными сообщениями и точными авторами.",
    ],
    uncertaintiesToReport: [
      "Явно перечислять аспекты, по которым информация не найдена или не прошла проверку.",
    ],
    planningStatus: "fallback",
  };
}

export function normalizeResearchPlan(value, {
  question = "",
  fallbackAspects = [],
  maxAspects = MAX_ASPECTS,
  maxSearchTerms = MAX_SEARCH_TERMS,
  maxAcceptanceCriteria = MAX_ACCEPTANCE_CRITERIA,
} = {}) {
  const parsed = typeof value === "string" ? parseJsonObject(value) : value;
  const limits = { maxAspects, maxSearchTerms, maxAcceptanceCriteria };
  const fallback = buildFallbackResearchPlan(question, fallbackAspects, limits);
  if (!parsed || !Array.isArray(parsed.aspects) || parsed.aspects.length === 0) {
    return { ...fallback, planningStatus: "fallback_invalid_plan" };
  }
  const responseLanguage = normalizeLanguage(
    parsed.response_language ?? parsed.responseLanguage,
    fallback.responseLanguage,
  );

  const safeMaximum = Math.max(1, Math.min(MAX_ASPECTS, Math.trunc(Number(maxAspects)) || MAX_ASPECTS));
  const safeSearchTerms = Math.max(1, Math.min(MAX_SEARCH_TERMS, Math.trunc(Number(maxSearchTerms)) || MAX_SEARCH_TERMS));
  const safeAcceptanceCriteria = Math.max(1, Math.min(MAX_ACCEPTANCE_CRITERIA, Math.trunc(Number(maxAcceptanceCriteria)) || MAX_ACCEPTANCE_CRITERIA));
  const explicitAspects = fallback.aspects.length > 0 &&
    fallback.aspects.every(aspect => /^requested_\d+$/u.test(aspect.id));

  let rawAspects = parsed.aspects.slice(0, safeMaximum);
  if (explicitAspects) {
    // A model may enrich explicit checklist points, but may not silently merge or drop them.
    rawAspects = fallback.aspects.map((original, index) => ({
      ...(rawAspects[index] && typeof rawAspects[index] === "object" ? rawAspects[index] : {}),
      id: original.id,
      label: original.label,
      focus: [original.focus, cleanText(rawAspects[index]?.focus, 180)]
        .filter(Boolean).join(" — ").slice(0, 320),
      search_terms: [
        ...original.searchTerms,
        ...(Array.isArray(rawAspects[index]?.search_terms) ? rawAspects[index].search_terms : []),
      ],
      acceptance_criteria: rawAspects[index]?.acceptance_criteria,
    })).slice(0, safeMaximum);
  }

  const aspects = rawAspects.map((raw, index) => {
    const original = explicitAspects ? fallback.aspects[index] : null;
    const focus = cleanText(raw?.focus || raw?.description || original?.focus || raw?.label, 320);
    const modelTerms = cleanStringArray(raw?.search_terms ?? raw?.searchTerms, safeSearchTerms);
    const terms = [...new Set([
      ...(original?.searchTerms || []),
      ...modelTerms,
    ])].slice(0, safeSearchTerms);
    const criteria = cleanStringArray(
      raw?.acceptance_criteria ?? raw?.acceptanceCriteria,
      safeAcceptanceCriteria,
      180,
    );
    return {
      id: original?.id || ("aspect_" + (index + 1)),
      label: original?.label || cleanText(raw?.label || raw?.title || ("Аспект " + (index + 1)), 110),
      focus: focus || original?.focus || "Проверить аспект исходного запроса.",
      searchTerms: terms.length ? terms : [focus || original?.focus || question.slice(0, 100)],
      acceptanceCriteria: criteria.length ? criteria : [
        defaultCompletionCriterion(responseLanguage),
      ],
    };
  });

  if (explicitAspects && aspects.length !== fallback.aspects.length) {
    return { ...fallback, planningStatus: "fallback_checklist_mismatch" };
  }

  const taskTypeCandidate = cleanText(parsed.task_type ?? parsed.taskType, 40);
  return {
    taskType: TASK_TYPES.has(taskTypeCandidate) ? taskTypeCandidate : "history_research",
    goal: cleanText(parsed.goal || question, 500) || cleanText(question, 500),
    responseLanguage,
    aspects,
    globalRequirements: cleanStringArray(
      parsed.global_requirements ?? parsed.globalRequirements,
      8,
      220,
    ),
    uncertaintiesToReport: cleanStringArray(
      parsed.uncertainties_to_report ?? parsed.uncertaintiesToReport,
      8,
      220,
    ),
    planningStatus: "planned",
  };
}

export async function createResearchPlan({
  env,
  question,
  chat = {},
  fallbackAspects = [],
  modelRunner,
  deadlineAt = null,
  signal = null,
  stage = "agent-lab-research-planner",
  settings = {},
} = {}) {
  const config = settings && typeof settings === "object" ? settings : {};
  const maxAspects = Math.max(1, Math.min(MAX_ASPECTS, Math.trunc(Number(config.maxAspects)) || MAX_ASPECTS));
  const maxSearchTerms = Math.max(1, Math.min(MAX_SEARCH_TERMS, Math.trunc(Number(config.maxSearchTerms)) || MAX_SEARCH_TERMS));
  const maxAcceptanceCriteria = Math.max(1, Math.min(MAX_ACCEPTANCE_CRITERIA, Math.trunc(Number(config.maxAcceptanceCriteria)) || MAX_ACCEPTANCE_CRITERIA));
  const maxTokens = Math.max(128, Math.min(8_192, Math.trunc(Number(config.maxTokens)) || 2_000));
  const reasoningEffort = ["minimal", "low", "medium", "high"].includes(config.reasoningEffort) ? config.reasoningEffort : "medium";
  const requestTimeoutMs = Math.max(2_500, Math.min(30_000, Math.trunc(Number(config.requestTimeoutMs)) || 12_000));
  const systemPrompt = String(config.systemPromptOverride || SYSTEM_PROMPT).slice(0, 12_000);
  const systemPromptAppend = String(config.systemPromptAppend || "").slice(0, 6_000);
  const fallback = buildFallbackResearchPlan(question, fallbackAspects, { maxAspects, maxSearchTerms, maxAcceptanceCriteria });
  const diagnostics = {
    status: "fallback",
    attempted: false,
    providerRequests: 0,
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, available: false },
    error: null,
  };

  if (signal?.aborted) {
    const error = new Error("Research planning was cancelled");
    error.code = "AGENT_REQUEST_ABORTED";
    throw error;
  }
  const remainingMs = deadlineAt == null ? requestTimeoutMs : deadlineAt - Date.now();
  if (typeof modelRunner !== "function" || remainingMs < 2_500) {
    diagnostics.error = typeof modelRunner !== "function"
      ? "planner_model_runner_unavailable"
      : "insufficient_planning_time";
    return { plan: fallback, diagnostics };
  }

  const aspectHints = fallback.aspects.map((aspect, index) => ({
    position: index + 1,
    label: aspect.label,
    focus: aspect.focus,
  }));
  const input = {
    messages: [
      { role: "system", content: [
        systemPrompt,
        "Лимиты этой задачи: не более " + maxAspects + " аспектов; не более " + maxSearchTerms + " поисковых формулировок на аспект; не более " + maxAcceptanceCriteria + " критериев на аспект.",
        systemPromptAppend,
      ].filter(Boolean).join("\n\n") },
      {
        role: "user",
        content: JSON.stringify({
          user_request: cleanText(extractResearchScope(question), 2_000),
          context: {
            chat_title: cleanText(chat?.title || "группа", 120),
            message_count: Math.max(0, Number(chat?.message_count) || 0),
            participant_count: Math.max(0, Number(chat?.participant_count) || 0),
            source_scope: "только сохранённая история текущей группы",
          },
          preliminary_hints_not_mandatory_categories: aspectHints,
        }),
      },
    ],
    response_format: { type: "json_object" },
    max_tokens: maxTokens,
    reasoning_effort: reasoningEffort,
  };

  diagnostics.attempted = true;
  diagnostics.providerRequests = 1;
  try {
    const response = await modelRunner(env, input, {
      stage,
      timeoutMs: Math.max(1_000, Math.min(requestTimeoutMs, remainingMs - 500)),
      ...(signal ? { signal } : {}),
    });
    if (signal?.aborted) {
      const error = new Error("Research planning was cancelled");
      error.code = "AGENT_REQUEST_ABORTED";
      throw error;
    }
    const usage = extractUsageMetrics(response);
    if (usage) {
      diagnostics.tokenUsage = {
        inputTokens: Number(usage.inputTokens || 0),
        outputTokens: Number(usage.outputTokens || 0),
        totalTokens: Number(usage.totalTokens || 0),
        available: true,
      };
    }
    const normalized = normalizeResearchPlan(extractModelText(response), {
      question,
      fallbackAspects,
      maxAspects,
      maxSearchTerms,
      maxAcceptanceCriteria,
    });
    diagnostics.status = normalized.planningStatus === "planned" ? "planned" : normalized.planningStatus;
    return {
      plan: normalized,
      diagnostics,
    };
  } catch (error) {
    if (signal?.aborted || error?.code === "AGENT_REQUEST_ABORTED") throw error;
    diagnostics.status = "fallback_provider_error";
    diagnostics.error = String(error?.message || "Research planner failed.")
      .replace(/AIza[0-9A-Za-z_-]{20,}/gu, "[скрытый ключ]")
      .slice(0, 180);
    return { plan: fallback, diagnostics };
  }
}
