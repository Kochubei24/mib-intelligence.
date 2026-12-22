import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFallbackResearchPlan,
  createResearchPlan,
  detectResponseLanguage,
  normalizeResearchPlan,
} from "../src/research-planner.js";

test("fallback plan detects Russian, Ukrainian and English request languages", () => {
  assert.equal(detectResponseLanguage("Найди, кто предложил решение и почему."), "ru");
  assert.equal(detectResponseLanguage("Знайди, хто запропонував рішення і чому."), "uk");
  assert.equal(detectResponseLanguage("Find who proposed the solution and why."), "en");
});

test("every normalized aspect receives a verifiable completion criterion", () => {
  const plan = normalizeResearchPlan({
    task_type: "history_research",
    goal: "Find the proposal.",
    response_language: "en",
    aspects: [{
      label: "Proposal",
      focus: "Who proposed it?",
      search_terms: ["proposed", "suggested"],
    }],
  }, {
    question: "Who proposed it?",
    fallbackAspects: [{ id: "scope", label: "Scope", focus: "Who proposed it?" }],
  });
  assert.equal(plan.responseLanguage, "en");
  assert.equal(plan.aspects[0].acceptanceCriteria.length, 1);
  assert.match(plan.aspects[0].acceptanceCriteria[0], /relevant source messages|source messages/u);
});

test("normalizes an adaptive plan with task-specific aspects and search aliases", () => {
  const plan = normalizeResearchPlan({
    task_type: "chronology",
    goal: "Установить, как менялось решение.",
    response_language: "ru",
    aspects: [
      {
        label: "Первоначальная инициатива",
        focus: "Кто первым предложил решение и в каком контексте.",
        search_terms: ["предложил", "давайте попробуем", "идея была"],
        acceptance_criteria: ["Найти самое раннее подтверждённое предложение."],
      },
      {
        label: "Причины изменения позиции",
        focus: "Найти причины, по которым участники изменили отношение.",
        search_terms: ["передумал", "не работает", "отказались"],
        acceptance_criteria: ["Отличить прямые объяснения от предположений."],
      },
    ],
    global_requirements: ["Не считать отсутствие сообщений доказательством отсутствия события."],
    uncertainties_to_report: ["Отметить неполную хронологию."],
  }, {
    question: "Кто предложил решение и почему от него отказались?",
  });

  assert.equal(plan.planningStatus, "planned");
  assert.equal(plan.taskType, "chronology");
  assert.equal(plan.aspects.length, 2);
  assert.equal(plan.aspects[0].id, "aspect_1");
  assert.equal(plan.aspects[0].label, "Первоначальная инициатива");
  assert.deepEqual(plan.aspects[0].searchTerms, ["предложил", "давайте попробуем", "идея была"]);
  assert.match(plan.aspects[1].focus, /изменили отношение/);
});

test("explicit user checklist items cannot be merged or silently dropped by planner output", () => {
  const fallbackAspects = [
    { id: "requested_1", label: "Пункт 1: Кто предложил?", focus: "Кто предложил?" },
    { id: "requested_2", label: "Пункт 2: Какие были возражения?", focus: "Какие были возражения?" },
    { id: "requested_3", label: "Пункт 3: Чем закончилось?", focus: "Чем закончилось?" },
  ];
  const plan = normalizeResearchPlan({
    task_type: "history_research",
    goal: "Разобрать предложение.",
    aspects: [{
      label: "Всё обсуждение",
      focus: "Одна общая тема.",
      search_terms: ["обсуждение", "решение"],
    }],
  }, {
    question: "1. Кто предложил?\n2. Какие были возражения?\n3. Чем закончилось?",
    fallbackAspects,
  });

  assert.equal(plan.aspects.length, 3);
  assert.deepEqual(plan.aspects.map(item => item.id), ["requested_1", "requested_2", "requested_3"]);
  assert.match(plan.aspects[0].focus, /Кто предложил/);
  assert.match(plan.aspects[1].focus, /Какие были возражения/);
  assert.match(plan.aspects[2].focus, /Чем закончилось/);
});

test("invalid or missing model plans fall back to the deterministic plan", () => {
  const fallbackAspects = [
    { id: "scope", label: "Предмет", focus: "Найти предмет обсуждения." },
    { id: "outcomes", label: "Результат", focus: "Установить итог." },
  ];
  const plan = normalizeResearchPlan("not JSON", {
    question: "Что обсуждали и чем закончилось?",
    fallbackAspects,
  });

  assert.equal(plan.planningStatus, "fallback_invalid_plan");
  assert.deepEqual(plan.aspects.map(item => item.id), ["scope", "outcomes"]);
  assert.equal(buildFallbackResearchPlan("Вопрос", []).aspects.length, 1);
});

test("planner uses structured JSON mode and safely returns a dynamic plan", async () => {
  let call = null;
  const result = await createResearchPlan({
    env: { GEMINI_API_KEY: "test" },
    question: "Найди, как изменилось отношение участников к решению.",
    chat: { title: "Тестовая группа", message_count: 120, participant_count: 8 },
    fallbackAspects: [{ id: "scope", label: "Тема", focus: "Решение." }],
    deadlineAt: Date.now() + 10_000,
    modelRunner: async (_env, input, options) => {
      call = { input, options };
      return {
        choices: [{
          message: {
            content: JSON.stringify({
              task_type: "chronology",
              goal: "Восстановить изменение отношения к решению.",
              response_language: "ru",
              aspects: [{
                label: "Первоначальная реакция",
                focus: "Найти первые реакции после предложения.",
                search_terms: ["сначала", "первое мнение", "поддержали"],
                acceptance_criteria: ["Установить первоначальные позиции."],
              }, {
                label: "Поздняя реакция",
                focus: "Найти поздние оценки и причины изменения.",
                search_terms: ["передумали", "больше не используем", "не подошло"],
                acceptance_criteria: ["Сопоставить позиции во времени."],
              }],
            }),
          },
        }],
        usage: { prompt_tokens: 500, completion_tokens: 200, total_tokens: 700 },
      };
    },
  });

  assert.equal(call.input.response_format.type, "json_object");
  assert.equal(call.input.reasoning_effort, "medium");
  assert.equal(call.options.stage, "agent-lab-research-planner");
  assert.equal(result.diagnostics.status, "planned");
  assert.equal(result.diagnostics.providerRequests, 1);
  assert.equal(result.diagnostics.tokenUsage.totalTokens, 700);
  assert.equal(result.plan.aspects.length, 2);
  assert.equal(result.plan.aspects[1].searchTerms[1], "больше не используем");
});

test("planner provider failures do not abort research and preserve fallback aspects", async () => {
  const result = await createResearchPlan({
    question: "Что происходило?",
    fallbackAspects: [{ id: "scope", label: "Тема", focus: "Найти обсуждение." }],
    deadlineAt: Date.now() + 10_000,
    modelRunner: async () => {
      const error = new Error("temporary provider overload");
      error.status = 503;
      throw error;
    },
  });

  assert.equal(result.diagnostics.status, "fallback_provider_error");
  assert.match(result.diagnostics.error, /temporary provider overload/);
  assert.equal(result.plan.planningStatus, "fallback");
  assert.equal(result.plan.aspects[0].id, "scope");
});

test("planner falls back without a provider call when deadline is nearly exhausted", async () => {
  let calls = 0;
  const result = await createResearchPlan({
    question: "Что происходило?",
    deadlineAt: Date.now() + 100,
    modelRunner: async () => { calls += 1; return {}; },
  });
  assert.equal(calls, 0);
  assert.equal(result.diagnostics.status, "fallback");
  assert.equal(result.diagnostics.error, "insufficient_planning_time");
});
