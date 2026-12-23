import test from "node:test";
import assert from "node:assert/strict";
import {
  createAdaptiveRecoveryPlan,
  mergeRecoveryQueryPlans,
  normalizeAdaptiveRecoveryQueries,
} from "../src/research-recovery.js";

const aspects = [
  {
    id: "scope",
    label: "Основная тема",
    focus: "Установить, какое решение обсуждали.",
    searchTerms: ["решение", "помощник"],
    acceptanceCriteria: ["Определить, какое решение обсуждали."],
  },
  {
    id: "reasons",
    label: "Причины изменения решения",
    focus: "Установить, почему от решения отказались.",
    searchTerms: ["отказались", "передумали"],
    acceptanceCriteria: ["Найти прямые объяснения причин отказа."],
  },
];

test("normalizer accepts only new bounded queries mapped to known aspects", () => {
  const result = normalizeAdaptiveRecoveryQueries({
    queries: [
      { aspect_id: "reasons", query: "почему решили отказаться", rationale: "Новая формулировка причины." },
      { aspect_id: "scope", query: "решение", rationale: "Повтор уже выполненного поиска." },
      { aspect_id: "unknown", query: "посторонняя тема" },
      { aspect_id: "reasons", query: "почему решили отказаться" },
      { aspect_id: "reasons", query: "что не устроило участников" },
      { aspect_id: "reasons", query: "какие были причины отказа" },
      { aspect_id: "reasons", query: "четвёртая формулировка сверх лимита" },
      { aspect_id: "scope", query: "название проекта" },
    ],
  }, {
    aspects,
    previousQueries: ["решение", "помощник", "передумали", "отказались"],
    maxQueries: 8,
    maxPerAspect: 3,
  });

  assert.deepEqual(result.map(item => item.query), [
    "почему решили отказаться",
    "что не устроило участников",
    "название проекта",
  ]);
  assert.ok(result.every(item => ["scope", "reasons"].includes(item.aspectId)));
  assert.ok(result.every(item => item.source === "adaptive_gap_planner"));
});

test("adaptive query normalization applies the configured character ceiling", () => {
  const longQuery = "эта поисковая фраза значительно длиннее установленного лимита";
  const [result] = normalizeAdaptiveRecoveryQueries({
    queries: [{ aspect_id: "reasons", query: longQuery }],
  }, {
    aspects,
    maxQueries: 1,
    maxPerAspect: 2,
    maxQueryLength: 24,
  });
  assert.equal(result.query.length, 24);
  assert.equal(result.query, longQuery.slice(0, 24));
});

test("merge interleaves adaptive and deterministic searches so one aspect cannot starve others", () => {
  const merged = mergeRecoveryQueryPlans(aspects,
    [
      { aspectId: "reasons", query: "почему отказались", source: "adaptive_gap_planner" },
      { aspectId: "reasons", query: "кто объяснил отказ", source: "adaptive_gap_planner" },
      { aspectId: "reasons", query: "причина решения", source: "adaptive_gap_planner" },
      { aspectId: "scope", query: "какое решение", source: "adaptive_gap_planner" },
    ],
    [
      { aspectId: "scope", query: "обсуждали решение", source: "deterministic_gap_closure" },
      { aspectId: "reasons", query: "почему отказались", source: "deterministic_gap_closure" },
    ],
  );

  assert.deepEqual(merged.map(item => item.aspectId), ["scope", "reasons", "scope", "reasons", "reasons"]);
  assert.equal(merged.length, 5);
  assert.equal(merged.filter(item => item.query === "почему отказались").length, 1);
});

test("merged adaptive and deterministic queries keep the configured maximum length", () => {
  const merged = mergeRecoveryQueryPlans(aspects,
    [{
      aspectId: "scope",
      query: "очень длинная формулировка поискового запроса",
      source: "adaptive_gap_planner",
    }],
    [{
      aspectId: "reasons",
      query: "ещё одна слишком длинная поисковая формулировка",
      source: "deterministic_gap_closure",
    }],
    { maxQueries: 2, maxQueryLength: 16 },
  );
  assert.equal(merged.length, 2);
  assert.equal(merged.every(item => item.query.length <= 16), true);
});

test("adaptive planner analyzes criteria, researcher reports and verified source excerpts", async () => {
  let captured = null;
  const result = await createAdaptiveRecoveryPlan({
    env: { GEMINI_API_KEY: "test" },
    question: "Почему участники отказались от решения и кто это объяснил?",
    researchPlan: {
      responseLanguage: "ru",
      goal: "Установить причины отказа.",
      aspects,
    },
    aspects,
    coverage: [
      { id: "scope", status: "verified", requiresFollowUp: false, maxMatchedCount: 12, verifiedSourceCount: 5, distinctAuthorCount: 3, evidenceDepth: "multi_researcher" },
      { id: "reasons", status: "verified", requiresFollowUp: false, maxMatchedCount: 16, verifiedSourceCount: 5, distinctAuthorCount: 4, evidenceDepth: "multi_researcher" },
    ],
    researcherResults: [
      {
        profile: { id: "archivist" },
        stats: {
          id: "archivist",
          status: "completed",
          coverageSearches: [
            { aspectId: "reasons", query: "отказались", matchedCount: 16, returnedMessageIds: ["101", "102"] },
          ],
        },
        report: "В обсуждении есть описание решения, но прямые причины отказа не установлены.",
      },
      {
        profile: { id: "auditor" },
        stats: {
          id: "auditor",
          status: "completed",
          coverageSearches: [
            { aspectId: "reasons", query: "передумали", matchedCount: 4, returnedMessageIds: ["103"] },
          ],
        },
        report: "Найдено несколько мнений, но нет прямого объяснения инициатора.",
      },
    ],
    evidenceById: new Map([
      ["101", { message_id: "101", author: "@alice", sender_type: "user", verified: true, text_truncated: false, date: "2026-12-01", text: "Мы перестали этим пользоваться, потому что это занимало слишком много времени." }],
      ["102", { message_id: "102", verified: false, text_truncated: false, text: "Непроверенный поисковый фрагмент, не передавать как источник." }],
      ["103", { message_id: "103", verified: true, text_truncated: true, text: "Усечённый текст тоже не передавать." }],
    ]),
    evidenceAspectMap: new Map([
      ["101", new Set(["reasons"])],
      ["102", new Set(["reasons"])],
      ["103", new Set(["reasons"])],
    ]),
    deadlineAt: Date.now() + 10_000,
    modelRunner: async (_env, input, options) => {
      captured = { input, options };
      return {
        choices: [{
          message: {
            content: JSON.stringify({
              queries: [
                {
                  aspect_id: "reasons",
                  query: "что занимало слишком много времени",
                  rationale: "Источник упоминает конкретную причину, нужен дополнительный контекст.",
                },
              ],
            }),
          },
        }],
        usage: { prompt_tokens: 800, completion_tokens: 100, total_tokens: 900 },
      };
    },
  });

  assert.equal(captured.input.response_format.type, "json_object");
  assert.equal(captured.input.reasoning_effort, "medium");
  assert.equal(captured.options.stage, "agent-lab-adaptive-gap-planner");
  const payload = JSON.parse(captured.input.messages[1].content);
  assert.equal(payload.aspects.find(item => item.aspect_id === "reasons").acceptance_criteria.length, 1);
  assert.equal(payload.previous_searches.length, 2);
  assert.equal(payload.researcher_reports.length, 2);
  const samples = payload.verified_source_samples.find(item => item.aspect_id === "reasons").verified_source_samples;
  assert.deepEqual(samples.map(item => item.message_id), ["101"]);
  assert.equal(samples[0].author, "@alice");
  assert.equal(samples[0].sender_type, "user");
  assert.equal(result.diagnostics.status, "planned");
  assert.equal(result.diagnostics.providerRequests, 1);
  assert.equal(result.diagnostics.tokenUsage.totalTokens, 900);
  assert.equal(result.queries[0].aspectId, "reasons");
  assert.equal(result.queries[0].query, "что занимало слишком много времени");
});

test("provider failure returns an empty bounded plan so deterministic recovery can continue", async () => {
  const result = await createAdaptiveRecoveryPlan({
    question: "Что произошло?",
    aspects,
    deadlineAt: Date.now() + 10_000,
    modelRunner: async () => {
      const error = new Error("temporary Gemini outage");
      error.status = 503;
      throw error;
    },
  });

  assert.deepEqual(result.queries, []);
  assert.equal(result.diagnostics.status, "fallback_provider_error");
  assert.match(result.diagnostics.error, /temporary Gemini outage/u);
});

test("planner skips the model call when the request deadline is nearly exhausted", async () => {
  let calls = 0;
  const result = await createAdaptiveRecoveryPlan({
    question: "What happened?",
    aspects,
    deadlineAt: Date.now() + 100,
    modelRunner: async () => { calls += 1; return {}; },
  });
  assert.equal(calls, 0);
  assert.equal(result.diagnostics.attempted, false);
  assert.equal(result.diagnostics.error, "insufficient_recovery_planning_time");
});
