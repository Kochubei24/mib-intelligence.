import test from "node:test";
import assert from "node:assert/strict";
import {
  runMultiAgentResearch,
  createMultiAgentProviderBudget,
  MULTI_AGENT_MAX_PROVIDER_REQUESTS,
  MULTI_AGENT_MAX_CONCURRENT_REQUESTS,
  MULTI_AGENT_MAX_SEMANTIC_AUDIT_BATCHES,
  buildResearchAspects,
  buildGapClosureQueries,
  validateCoordinatorEvidence,
  auditClaimTraceability,
  getCoordinatorEvidenceBank,
  ensureAspectCoverage,
  normalizeSearchAspectMapping,
  buildAspectAnswerFromClaims,
  constrainSearchToolAspectIds,
  isSemanticQuotaLimitError,
  isRetryableSemanticAuditError,
  isProviderQuotaExhaustedError,
  buildDeterministicCoordinatorFallback,
  captureToolEvidence,
  normalizeJudgeEvaluation,
  buildJudgeQueryPlan,
  MULTI_AGENT_JUDGE_THRESHOLD,
} from "../src/agent-lab-multi.js";

test("Judge scores research quality and cannot pass unresolved evidence gaps", () => {
  assert.equal(MULTI_AGENT_JUDGE_THRESHOLD, 99);
  const aspects = [
    { id: "interaction_commands", label: "Способы взаимодействия и команды" },
    { id: "display_name", label: "Предложение изменить отображаемое имя" },
  ];
  const coverage = [
    { id: "interaction_commands", status: "verified", requiresFollowUp: false },
    { id: "display_name", status: "unverified", requiresFollowUp: true },
  ];
  const evaluation = normalizeJudgeEvaluation({
    score: 100,
    summary: "Работа выглядит завершённой.",
    gaps: [{
      aspect_id: "display_name",
      reason: "Не открыт полный текст предложения.",
      missing_evidence: "Нужно подтвердить предложение автора.",
      queries: ["Archero_support"],
    }],
  }, aspects, coverage);
  assert.equal(evaluation.valid, true);
  assert.equal(evaluation.rawScore, 100);
  assert.equal(evaluation.score, 98);
  assert.equal(evaluation.scoreCappedByEvidenceLedger, true);
  assert.deepEqual(evaluation.unresolvedAspectIds, ["display_name"]);

  const plan = buildJudgeQueryPlan(evaluation, aspects, coverage, [{
    profile: { id: "archivist" },
    stats: { coverageSearches: [{ query: "Archero_support" }] },
  }]);
  assert.ok(plan.some(item => item.aspectId === "display_name" && item.query !== "Archero_support"));
});

test("Judge-directed archive retrieval respects configurable query count, per-aspect count and length", () => {
  const aspects = [
    { id: "topic_a", label: "Основная тема", searchTerms: ["поисковая фраза A"] },
    { id: "topic_b", label: "Вторая тема", searchTerms: ["поисковая фраза B"] },
  ];
  const coverage = aspects.map(aspect => ({
    id: aspect.id,
    status: "verified",
    requiresFollowUp: false,
  }));
  const evaluation = normalizeJudgeEvaluation({
    score: 75,
    summary: "Есть конкретные пробелы.",
    gaps: [
      {
        aspect_id: "topic_a",
        reason: "Нужны детали.",
        missing_evidence: "Проверить реплики.",
        queries: ["очень длинная поисковая формулировка для первого аспекта", "вторая формулировка первого аспекта"],
      },
      {
        aspect_id: "topic_b",
        reason: "Нужен автор.",
        missing_evidence: "Проверить автора.",
        queries: ["поисковая формулировка второго аспекта"],
      },
    ],
  }, aspects, coverage, 96, { maxQueriesPerAspect: 1, maxQueryLength: 24 });

  assert.equal(evaluation.score, 75);
  assert.equal(evaluation.gaps[0].queries.length, 1);
  assert.equal(evaluation.gaps[0].queries[0].length <= 24, true);

  const plan = buildJudgeQueryPlan(evaluation, aspects, coverage, [], {
    maxQueriesPerRound: 2,
    maxQueriesPerAspect: 1,
    maxQueryLength: 24,
  });
  assert.equal(plan.length <= 2, true);
  assert.equal(new Set(plan.map(item => item.aspectId)).size, plan.length);
  assert.equal(plan.every(item => item.query.length <= 24), true);
});

test("deterministic gap closure respects the configured per-aspect retry limit", () => {
  const aspects = [
    { id: "requested_1", label: "Первая часть", focus: "Первая часть", searchTerms: ["первая часть"], acceptanceCriteria: ["есть контекст"] },
  ];
  const coverage = [{
    id: "requested_1",
    requiresFollowUp: true,
    matchedCount: 1,
    maxMatchedCount: 1,
    verifiedSourceCount: 1,
    evidenceDepth: "single_source",
  }];
  const results = [{ stats: { coverageSearches: [] } }];
  const plan = buildGapClosureQueries(aspects, coverage, results, {
    maxQueries: 8,
    maxQueriesPerAspect: 1,
  });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].aspectId, "requested_1");
});

test("a sub-99 Judge score triggers fresh aspect searches even without explicit gaps", () => {
  const aspects = [
    { id: "interaction_commands", label: "Способы взаимодействия и команды", searchTerms: ["/fix", "/help", "Советник"] },
    { id: "display_name", label: "Предложение изменить отображаемое имя", searchTerms: ["Archero_support", "имя бота"] },
  ];
  const completeCoverage = aspects.map(aspect => ({
    id: aspect.id,
    status: "verified",
    requiresFollowUp: false,
  }));
  const evaluation = normalizeJudgeEvaluation({
    score: 80,
    summary: "Судья не считает работу безупречной, но не указал фразы.",
    gaps: [],
  }, aspects, completeCoverage);
  const plan = buildJudgeQueryPlan(evaluation, aspects, completeCoverage, [
    { profile: { id: "archivist" }, stats: { coverageSearches: [] } },
    { profile: { id: "auditor" }, stats: { coverageSearches: [] } },
  ]);
  assert.ok(plan.length > 0);
  assert.deepEqual([...new Set(plan.map(item => item.aspectId))].sort(), [
    "display_name",
    "interaction_commands",
  ]);
});

test("search candidates keep their aspect until full context confirms the source", () => {
  const aspects = [
    { id: "interaction_commands", label: "Способы взаимодействия и команды", searchTerms: ["/fix", "/help", "Советник"] },
    { id: "display_name", label: "Предложение изменить отображаемое имя", searchTerms: ["Archero_support", "имя бота"] },
  ];
  const stats = { id: "archivist", coverageSearches: [] };
  const evidenceById = new Map();
  const evidenceAspectMap = new Map();
  const evidenceCandidateAspectMap = new Map();

  captureToolEvidence("search_chat_messages", {
    query_results: [
      { query: "бот", matched_count: 2, returned_message_ids: ["47524", "47554"] },
      { query: "имя", matched_count: 1, returned_message_ids: ["47556"] },
    ],
    // Search results may omit previews entirely. Keep ID-to-aspect candidates
    // until a full source context is opened and classified.
    messages: [],
  }, stats, aspects, evidenceById, evidenceAspectMap, {
    queries: ["бот", "имя"],
    aspect_ids: ["interaction_commands", "display_name"],
  }, evidenceCandidateAspectMap);

  assert.deepEqual([...evidenceCandidateAspectMap.get("47524")], ["interaction_commands"]);
  assert.deepEqual([...evidenceCandidateAspectMap.get("47554")], ["interaction_commands"]);
  assert.deepEqual([...evidenceCandidateAspectMap.get("47556")], ["display_name"]);
  assert.equal(evidenceAspectMap.size, 0);

  captureToolEvidence("get_chat_message_contexts", {
    messages: [
      {
        message_id: "47524",
        author: "@CABBA1",
        sender_type: "user",
        text: "А бот отвечает только по игре и имеет знания исключительно по ней, а для исправления неверных ответов служит команда /fix",
        text_truncated: false,
      },
      {
        message_id: "47554",
        author: "@CABBA1",
        sender_type: "user",
        text: "И вам если че не нужно вечно тегать сообщение бота, чтоб что-то спросить. Можно просто обратиться к нему на «Советник».",
        text_truncated: false,
      },
      {
        message_id: "47556",
        author: "@DivineWukong",
        sender_type: "user",
        text: "Впринципе его можно так и подписать. А то Archero_support, имя Советник не очевидно.",
        text_truncated: false,
      },
    ],
  }, stats, aspects, evidenceById, evidenceAspectMap, {
    message_ids: [47524, 47554, 47556],
  }, evidenceCandidateAspectMap);

  assert.deepEqual([...evidenceAspectMap.get("47524")], ["interaction_commands"]);
  assert.deepEqual([...evidenceAspectMap.get("47554")], ["interaction_commands"]);
  assert.deepEqual([...evidenceAspectMap.get("47556")], ["display_name"]);
  assert.equal(evidenceById.get("47524").verified, true);
  assert.equal(evidenceById.get("47554").verified, true);
  assert.equal(evidenceById.get("47556").verified, true);
});

const tools = [
  {
    name: "search_chat_messages",
    description: "search",
    parameters: {
      type: "object",
      properties: { queries: { type: "array" }, aspect_ids: { type: "array" } },
      required: ["queries"],
    },
  },
  { name: "get_chat_message_contexts", description: "batch context" },
  { name: "get_chat_message_context", description: "single context" },
  { name: "count_chat_participants", description: "count" },
];

function usageResult() {
  return {
    choices: [{ message: { content: "ok" } }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 10 },
    },
  };
}

test("Judge sends a low-scoring aspect back to archive and rechecks after new evidence", async () => {
  const question = "Найди в истории обсуждение проверки отдельного игрового помощника.";
  const aspectId = "scope";
  const judgeStages = [];
  const executeTool = async (name, args) => {
    if (name === "search_chat_messages") {
      return {
        query_results: args.queries.map(query => ({
          query,
          matched_count: query === "новая точная фраза от Судьи" ? 1 : 2,
          returned_message_ids: query === "новая точная фраза от Судьи" ? ["203"] : ["201", "202"],
        })),
        messages: [],
      };
    }
    if (name === "get_chat_message_contexts") {
      return {
        messages: args.message_ids.map(id => ({
          message_id: String(id),
          author: id === 203 ? "@carol" : "@alice",
          sender_type: "user",
          text: "Полный исходный текст о проверке отдельного игрового помощника, источник " + id + ".",
          text_truncated: false,
        })),
      };
    }
    return { messages: [] };
  };
  const runAgentFn = async options => {
    if (options.stage.endsWith("-coordinator")) {
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: "### [scope] Проверка помощника\nИсточники сопоставлены.", modelCalls: 1, modelRetries: 0 };
    }
    if (options.stage.includes("-judge-round-")) {
      judgeStages.push(options.stage);
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      const firstRound = options.stage.endsWith("-1");
      return {
        text: JSON.stringify(firstRound ? {
          score: 80,
          summary: "Не хватает дополнительного подтверждения по основному пункту.",
          gaps: [{
            aspect_id: aspectId,
            reason: "Нужен независимый дополнительный источник.",
            missing_evidence: "Открыть ещё одно исходное сообщение.",
            queries: ["новая точная фраза от Судьи"],
          }],
        } : {
          score: 100,
          summary: "Недостающий источник открыт, критерий закрыт.",
          gaps: [],
        }),
        modelCalls: 1,
        modelRetries: 0,
      };
    }

    await options.executeTool("search_chat_messages", {
      queries: ["первичный поиск помощника"],
      aspect_ids: [aspectId],
    }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: [201, 202] }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return {
      text: "Исследователь собрал два исходных сообщения по пункту.",
      modelCalls: 1,
      modelRetries: 0,
    };
  };

  const result = await runMultiAgentResearch({
    question,
    chat: {},
    tools,
    executeTool,
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 60_000,
    enableJudge: true,
    enableStructuredCoordinator: false,
  });

  assert.deepEqual(judgeStages, [
    "agent-lab-multi-judge-round-1",
    "agent-lab-multi-judge-round-2",
  ], JSON.stringify({
    judge: result.judge,
    gapClosure: result.gapClosure,
    coverage: result.coverage,
    agents: result.agents.map(agent => ({
      id: agent.id,
      status: agent.status,
      searchCalls: agent.searchCalls,
      toolCalls: agent.toolCalls,
      error: agent.error,
    })),
  }));
  assert.equal(result.judge.status, "passed");
  assert.equal(result.judge.score, 100);
  assert.equal(result.judge.retrievalRounds, 1);
  assert.ok(result.gapClosure.openedSourceIds.includes("203"));
  assert.ok(result.coverage[0].verifiedSourceIds.includes("203"));
  const archivist = result.agents.find(agent => agent.id === "archivist");
  const auditor = result.agents.find(agent => agent.id === "auditor");
  const judge = result.agents.find(agent => agent.id === "judge");
  assert.ok(archivist.searchCalls >= 2);
  assert.ok(auditor.searchCalls >= 2);
  assert.ok(archivist.toolCalls >= 4);
  assert.ok(auditor.toolCalls >= 4);
  assert.equal(judge.toolCalls, 0, "Judge evaluates evidence but the two researchers perform database retrieval");
});

test("shared multi-agent provider budget caps total calls, concurrency and per-call timeout", async () => {
  const deadlineAt = Date.now() + 2_000;
  const budget = createMultiAgentProviderBudget({ deadlineAt, maxProviderRequests: 3 });
  let providerCalls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const runner = async (_env, _input, options) => {
    providerCalls += 1;
    assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 18_000);
    await gate;
    return usageResult();
  };

  const first = budget.run(runner, {}, {}, { timeoutMs: 50_000 });
  const second = budget.run(runner, {}, {}, { timeoutMs: 50_000 });
  await Promise.resolve();
  await assert.rejects(
    budget.run(runner, {}, {}, {}),
    error => error.code === "AGENT_PROVIDER_CONCURRENCY_LIMIT" &&
      error.providerRequestStarted === false,
  );
  release();
  await Promise.all([first, second]);

  await budget.run(runner, {}, {}, {});
  await assert.rejects(
    budget.run(runner, {}, {}, {}),
    error => error.code === "AGENT_PROVIDER_BUDGET_EXCEEDED" &&
      error.providerRequestStarted === false,
  );

  assert.equal(providerCalls, 3);
  assert.deepEqual(budget.snapshot(), {
    providerRequests: 3,
    maxProviderRequests: 3,
    remainingProviderRequests: 0,
    inFlightRequests: 0,
    peakConcurrentRequests: 2,
    maxConcurrentRequests: 2,
    deadlineConfigured: true,
  });
  assert.equal(MULTI_AGENT_MAX_PROVIDER_REQUESTS, 54);
  assert.equal(MULTI_AGENT_MAX_SEMANTIC_AUDIT_BATCHES, 5);
  assert.equal(MULTI_AGENT_MAX_CONCURRENT_REQUESTS, 2);
});

test("shared multi-agent provider budget carries client cancellation and rejects later provider calls", async () => {
  const controller = new AbortController();
  const budget = createMultiAgentProviderBudget({
    deadlineAt: Date.now() + 2_000,
    signal: controller.signal,
  });
  let providerCalls = 0;
  await assert.rejects(
    budget.run(async (_env, _input, options) => {
      providerCalls += 1;
      assert.equal(options.signal, controller.signal);
      controller.abort();
      return usageResult();
    }, {}, {}, {}),
    error => error.code === "AGENT_REQUEST_ABORTED" &&
      error.providerRequestStarted === true,
  );
  assert.equal(providerCalls, 1);
  assert.equal(budget.snapshot().inFlightRequests, 0);
  await assert.rejects(
    budget.run(async () => {
      providerCalls += 1;
      return usageResult();
    }, {}, {}, {}),
    error => error.code === "AGENT_REQUEST_ABORTED" &&
      error.providerRequestStarted === false,
  );
  assert.equal(providerCalls, 1);
});

test("shared multi-agent provider budget rejects work after the absolute deadline", async () => {
  const budget = createMultiAgentProviderBudget({ deadlineAt: Date.now() - 1 });
  let providerCalls = 0;
  await assert.rejects(
    budget.run(async () => {
      providerCalls += 1;
      return usageResult();
    }, {}, {}, {}),
    error => error.code === "AGENT_DEADLINE_EXPIRED" &&
      error.providerRequestStarted === false,
  );
  assert.equal(providerCalls, 0);
  assert.equal(budget.snapshot().providerRequests, 0);
});

test("multi-agent research runs investigators sequentially and coordinates their evidence", async () => {
  const stages = [];
  const prompts = [];
  let activeResearchers = 0;
  let peakResearchers = 0;
  let modelRequests = 0;
  const runAgentFn = async options => {
    stages.push(options.stage);
    prompts.push(options.messages[0].content);
    if (!options.stage.endsWith("coordinator")) {
      assert.equal(options.maxModelCalls, 8);
      assert.equal(options.maxTokens, 3_200);
      assert.equal(options.reasoningEffort, "low");
    }
    if (options.stage.endsWith("coordinator")) {
      assert.equal(options.maxModelCalls, 2);
      assert.equal(options.maxTokens, 4_000);
      assert.equal(options.reasoningEffort, "low");
      const combinedBrief = options.messages[1].content;
      assert.match(combinedBrief, /ОТЧЁТ АРХИВИСТА/);
      assert.match(combinedBrief, /ОТЧЁТ АУДИТОРА/);
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: "Единый ответ с двумя наборами доказательств.", modelCalls: 1, modelRetries: 0 };
    }

    activeResearchers += 1;
    peakResearchers = Math.max(peakResearchers, activeResearchers);
    await Promise.resolve();
    await options.executeTool("search_chat_messages", { queries: ["бот"] }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: [101] }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    activeResearchers -= 1;
    return {
      text: "Подтверждённая находка из " + options.stage + ": ID 101, автор @alice.",
      modelCalls: 1,
      modelRetries: 0,
    };
  };

  const result = await runMultiAgentResearch({
    env: {},
    question: "Что обсуждали участники?",
    chat: { title: "Arc2", message_count: 1098, participant_count: 23 },
    tools,
    executeTool: async name => ({ ok: true, name }),
    modelRunner: async () => {
      modelRequests += 1;
      return usageResult();
    },
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });

  assert.equal(peakResearchers, 1);
  assert.deepEqual(stages, [
    "agent-lab-multi-archivist",
    "agent-lab-multi-auditor",
    "agent-lab-multi-coordinator",
  ]);
  assert.notEqual(prompts[0], prompts[1]);
  assert.match(prompts[0], /Архивист/);
  assert.match(prompts[1], /Аудитор/);
  assert.match(prompts[0], /Лексическое совпадение само по себе не доказывает тематическую относимость/);
  assert.match(prompts[1], /get_chat_message_context/);
  assert.match(prompts[0], /сообщения автора с подтверждённой ролью/);
  assert.match(prompts[2], /не считай комментарий другого участника ответом/);
  assert.doesNotMatch(result.text, /Единый ответ/);
  assert.equal(result.semanticAudit.removedClaimCount, 1);
  // The coordinator's untraceable claim is withheld without spending a model
  // call on semantic review when no verified source/author pair exists.
  assert.equal(result.modelCalls, 3);
  assert.equal(result.toolCalls, 5);
  assert.equal(result.gapClosure.attempted, true);
  assert.equal(result.gapClosure.searchCalls, 1);
  assert.equal(result.providerRequests, 3);
  assert.equal(modelRequests, 3);
  assert.deepEqual(result.modelBudget, {
    providerRequests: 3,
    maxProviderRequests: 54,
    remainingProviderRequests: 51,
    inFlightRequests: 0,
    peakConcurrentRequests: 1,
    maxConcurrentRequests: 2,
    deadlineConfigured: true,
  });
  assert.equal(result.completeness.evidenceCompleteAspectCount, 0);
  assert.deepEqual(result.completeness.evidenceIncompleteAspectIds, ["scope"]);
  assert.equal(result.tokenUsage.totalTokens, 360);
  assert.equal(result.tokenUsage.cachedInputTokens, 30);
  assert.deepEqual(result.agents.map(agent => agent.status), ["completed", "completed", "completed"]);
  assert.deepEqual(result.toolNames, ["search_chat_messages", "get_chat_message_contexts"]);
});

test("semantic quota classification stops review after provider quota exhaustion", () => {
  const quotaError = new Error("You exceeded your current quota, please check your plan and billing details.");
  const rateLimitError = Object.assign(new Error("Too many requests"), { status: 429 });
  const resourceExhausted = Object.assign(new Error("RESOURCE_EXHAUSTED"), { status: 503 });
  const temporaryOutage = Object.assign(new Error("Gemini service unavailable"), { status: 503 });

  assert.equal(isSemanticQuotaLimitError(quotaError), true);
  assert.equal(isSemanticQuotaLimitError(rateLimitError), true);
  assert.equal(isSemanticQuotaLimitError(resourceExhausted), true);
  assert.equal(isSemanticQuotaLimitError(temporaryOutage), false);
  assert.equal(isRetryableSemanticAuditError(Object.assign(new Error("high demand"), { status: 503 })), true);
  assert.equal(isRetryableSemanticAuditError(temporaryOutage), true);
  assert.equal(isRetryableSemanticAuditError(quotaError), false);
  assert.equal(isRetryableSemanticAuditError(rateLimitError), false);
});

test("final Auditor reviews every factual claim against the exact cited source IDs", async () => {
  const answer = [
    "Участник предложил создать помощника: ID 101, автор: @alice — «создать помощника».",
    "Участник сообщил, что API стоил 20 долларов: ID 102, автор: @bob.",
    "MIB описал философскую дискуссию об уничтожении человечества и космосе: ID 103, автор: MIB — «Философские рассуждения об уничтожении человечества и космосе».",
  ].join("\n");
  const stages = [];
  const runAgentFn = async options => {
    stages.push(options.stage);
    if (options.stage.endsWith("coordinator")) {
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: answer, modelCalls: 1, modelRetries: 0 };
    }
    await options.executeTool("search_chat_messages", {
      queries: ["помощник", "API", "Философские"],
      aspect_ids: ["people", "costs", "scope"],
    }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: [101, 102, 103] }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Исследовательский отчёт.", modelCalls: 1, modelRetries: 0 };
  };
  let semanticInput = null;
  let semanticAttempts = 0;
  const semanticStartedAt = Date.now();
  const result = await runMultiAgentResearch({
    question: "Кто предложил помощника и сколько стоил API?",
    chat: {},
    tools,
    executeTool: async name => {
      if (name === "search_chat_messages") {
        return {
          query_results: [
            { query: "помощник", matched_count: 1, returned_message_ids: ["101"] },
            { query: "API", matched_count: 1, returned_message_ids: ["102"] },
            { query: "Философские", matched_count: 1, returned_message_ids: ["103"] },
          ],
          messages: [
            { message_id: "101", author: "@alice", text: "Предложили создать помощника.", matched_queries: ["помощник"] },
            { message_id: "102", author: "@bob", text: "Обсуждали цену API, точную сумму не называли.", matched_queries: ["API"] },
            { message_id: "103", author: "MIB", sender_type: "bot", text: "Философские рассуждения об уничтожении человечества и космосе.", matched_queries: ["Философские"] },
          ],
        };
      }
      if (name === "get_chat_message_contexts") {
        return { messages: [
          { message_id: "101", author: "@alice", text: "Предложили создать помощника." },
          { message_id: "102", author: "@bob", text: "Обсуждали цену API, точную сумму не называли." },
          { message_id: "103", author: "MIB", sender_type: "bot", text: "Философские рассуждения об уничтожении человечества и космосе." },
        ] };
      }
      return { messages: [] };
    },
    modelRunner: async (_env, input, options) => {
      if (options.stage === "agent-lab-multi-auditor-semantic-review") {
        semanticInput = input;
        semanticAttempts += 1;
        if (semanticAttempts <= 2) {
          throw Object.assign(
            new Error("This model is currently experiencing high demand. Please try again later."),
            { status: 503 },
          );
        }
        return {
          choices: [{ message: { content: JSON.stringify({ claims: [
            { claim_id: "C1", verdict: "supported", source_ids: ["101"], reason: "The message states the proposal." },
            { claim_id: "C2", verdict: "unsupported", source_ids: ["102"], reason: "The source gives no exact amount." },
            { claim_id: "C3", verdict: "unsupported", source_ids: ["103"], reason: "The source is a bot summary of an unrelated philosophical topic, not an answer to the API/helper question." },
          ] }) } }],
          usage: { prompt_tokens: 200, completion_tokens: 60, total_tokens: 260 },
        };
      }
      return usageResult();
    },
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });

  assert.ok(semanticInput);
  assert.equal(semanticAttempts, 3, "two transient high-demand failures should receive two bounded retries");
  assert.ok(Date.now() - semanticStartedAt >= 2_800, "transient retries must include deliberate backoff");
  assert.deepEqual(semanticInput.response_format, { type: "json_object" });
  assert.equal(semanticInput.max_tokens, 3_200);
  assert.equal(semanticInput.reasoning_effort, "medium");
  assert.match(semanticInput.messages[0].content, /отвечает ли само утверждение на исходный вопрос/);
  assert.match(semanticInput.messages[0].content, /его собственные ответы, сводки и рассуждения о других темах не подтверждают утверждения об отзывах/);
  assert.match(semanticInput.messages[1].content, /Философские рассуждения об уничтожении человечества и космосе/);
  assert.match(semanticInput.messages[0].content, /sender_type=bot/);
  const semanticPayload = JSON.parse(semanticInput.messages[1].content);
  assert.equal(semanticPayload.verified_sources.find(source => source.message_id === "103").sender_type, "bot");
  assert.equal(result.semanticAudit.status, "needs_revision");
  assert.equal(result.semanticAudit.expectedClaimCount, 3);
  assert.equal(result.semanticAudit.checkedClaimCount, 3);
  assert.equal(result.semanticAudit.supportedClaimCount, 1);
  assert.equal(result.semanticAudit.unsupportedClaimCount, 2);
  assert.equal(result.semanticAudit.allClaimsSupported, false);
  assert.deepEqual(result.claimAudit.claims.map(claim => claim.claimId), ["C1", "C2", "C3"]);
  assert.deepEqual(
    result.semanticAudit.claims.map(claim => ({ claimId: claim.claimId, verdict: claim.verdict })),
    [
      { claimId: "C1", verdict: "supported" },
      { claimId: "C2", verdict: "unsupported" },
      { claimId: "C3", verdict: "unsupported" },
    ],
  );
  assert.equal(result.semanticAudit.removedClaimCount, 2);
  assert.equal(result.semanticAudit.removedClaimIds.includes("C2"), true);
  assert.equal(result.semanticAudit.removedClaimIds.includes("C3"), true);
  assert.doesNotMatch(result.text, /20 долларов/);
  assert.doesNotMatch(result.text, /MIB описал философскую дискуссию/);
  assert.match(result.text, /Участник предложил создать помощника/);
  assert.equal(result.researchStatus, "partial");
  assert.match(result.text, /смысловая проверка не закрыла все аспекты/);
  assert.equal(result.agents.find(agent => agent.id === "auditor").modelCalls, 2);
  assert.equal(result.agents.find(agent => agent.id === "auditor").modelRetries, 2);
});

test("multi-agent coordinator marks a failed researcher as incomplete instead of hiding it", async () => {
  let coordinatorInput = "";
  const runAgentFn = async options => {
    if (options.stage.endsWith("auditor")) {
      options.beforeModelCall();
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(
          options.modelRunner({}, { messages: [] }, { stage: options.stage }),
          /Temporary Gemini outage/
        );
      }
      throw new Error("Temporary Gemini outage");
    }
    if (options.stage.endsWith("coordinator")) {
      coordinatorInput = options.messages[1].content;
      options.beforeModelCall();
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: "Частичный ответ; аудит не завершён.", modelCalls: 1, modelRetries: 0 };
    }
    options.beforeModelCall();
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Архивист нашёл ID 101.", modelCalls: 1, modelRetries: 0 };
  };

  const result = await runMultiAgentResearch({
    question: "Что обсуждали?",
    chat: {},
    tools,
    executeTool: async () => null,
    modelRunner: async (_env, _input, options) => {
      if (options.stage.endsWith("auditor")) {
        const error = new Error("Temporary Gemini outage");
        error.status = 503;
        throw error;
      }
      return usageResult();
    },
    runAgentFn,
    deadlineAt: Date.now() + 3_000,
  });

  assert.match(coordinatorInput, /ОТЧЁТ АУДИТОРА \(failed\)/);
  assert.match(coordinatorInput, /Temporary Gemini outage/);
  assert.equal(result.agents[1].status, "failed");
  assert.equal(result.agents[1].modelCalls, 1);
  assert.equal(result.agents[1].providerRequests, 2);
  assert.equal(result.agents[1].modelRetries, 1);
  assert.equal(result.agents[2].status, "completed");
  assert.equal(result.researchStatus, "partial");
  assert.deepEqual(result.failedResearchers.map(item => item.id), ["auditor"]);
  assert.equal(result.gapClosure.takeover.status, "skipped");
  assert.deepEqual(result.completeness.missingAspectIds, ["scope"]);
  assert.match(result.text, /Частичное исследование/);
  assert.match(result.text, /не завершились исследователи: Аудитор/);
  assert.doesNotMatch(result.text, /Подтверждённая находка из/);
});



test("a surviving researcher takes over unfinished aspects with the failed agent's progress and sources", async () => {
  const question = [
    "Восстанови две инициативы.",
    "1. Программа для расчёта шансов выпадения.",
    "2. Расходы на Gemini API и варианты оплаты.",
  ].join("\n");
  let handoffPayload = null;
  let coordinatorInput = "";
  let handoffToolsRequiredAspectIds = false;

  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      coordinatorInput = options.messages[1].content;
      options.beforeModelCall();
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return {
        text: [
          "### requested_1: Программа для расчёта шансов выпадения",
          "Подтверждён источник ID 101.",
          "### requested_2: Расходы на Gemini API и варианты оплаты",
          "Подтверждены источники ID 202 и ID 302.",
        ].join("\n"),
        modelCalls: 1,
        modelRetries: 0,
      };
    }

    if (options.stage.endsWith("-handoff")) {
      handoffPayload = JSON.parse(options.messages[1].content);
      const searchTool = options.tools.find(tool => tool.name === "search_chat_messages");
      handoffToolsRequiredAspectIds = searchTool.parameters.required.includes("aspect_ids");
      options.beforeModelCall();
      await options.executeTool("search_chat_messages", {
        queries: ["дополнительная проверка программы", "оплата Gemini"],
        aspect_ids: ["requested_1", "requested_2"],
      }, {});
      await options.executeTool("get_chat_message_contexts", { message_ids: [301, 302] }, {});
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return {
        text: "Дополнение: переданные пробелы проверены по новым источникам ID 301 и ID 302.",
        modelCalls: 1,
        modelRetries: 0,
      };
    }

    if (options.stage.endsWith("auditor")) {
      options.beforeModelCall();
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      await options.executeTool("search_chat_messages", {
        queries: ["программа для расчёта шансов", "стоимость Gemini API"],
      }, {});
      await options.executeTool("get_chat_message_contexts", { message_ids: [202] }, {});
      const error = new Error("Auditor stopped after collecting evidence");
      error.agentProgress = {
        partialAnswer: "Предварительный вывод аудитора: расходы и оплата требуют уточнения.",
        modelCallsAttempted: 1,
        toolCallsExecuted: 2,
        successfulToolCalls: 2,
        toolsUsed: ["search_chat_messages", "get_chat_message_contexts"],
      };
      throw error;
    }

    options.beforeModelCall();
    await options.executeTool("search_chat_messages", {
      queries: ["программа для расчёта шансов", "стоимость Gemini API"],
    }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: [101] }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return {
      text: "Архивист собрал начальные материалы по обеим инициативам.",
      modelCalls: 1,
      modelRetries: 0,
    };
  };

  const result = await runMultiAgentResearch({
    question,
    chat: { title: "Arc2" },
    tools,
    executeTool: async (name, args, metadata = {}) => {
      if (name === "search_chat_messages") {
        const aspectIds = args.aspect_ids || ["requested_1", "requested_2"];
        const isHandoff = Boolean(metadata.handoffFrom);
        const byAspect = aspectIds.map((aspectId, index) => {
          const query = args.queries[index];
          const messageId = isHandoff
            ? (aspectId === "requested_1" ? "301" : "302")
            : metadata.agent === "auditor"
              ? (aspectId === "requested_1" ? "102" : "202")
              : (aspectId === "requested_1" ? "101" : "201");
          return { query, matched_count: 1, returned_message_ids: [messageId] };
        });
        return {
          query_results: byAspect,
          messages: byAspect.map(item => ({
            message_id: item.returned_message_ids[0],
            author: "@search",
            text: "Короткий поисковый фрагмент по запросу " + item.query,
            matched_queries: [item.query],
          })),
        };
      }
      if (name === "get_chat_message_contexts") {
        const texts = {
          "101": "Полный исходный текст о создании программы для расчёта шансов.",
          "102": "Поиск нашёл раннее сообщение о калькуляторе шансов.",
          "202": "Полное исходное сообщение о расходах Gemini API и способах оплаты.",
          "301": "Дополнительное подтверждение разработки программы для расчёта шансов.",
          "302": "Дополнительное подтверждение оплаты Gemini API.",
        };
        const authors = {
          "101": "@alice", "102": "@carol", "202": "@dave",
          "301": "@alice", "302": "@bob",
        };
        return {
          messages: args.message_ids.map(id => ({
            message_id: String(id),
            author: authors[String(id)] || "@unknown",
            text: texts[String(id)] || "Полный исходный текст " + id,
            text_truncated: false,
          })),
        };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 30_000,
  });

  assert.ok(handoffPayload);
  assert.equal(handoffPayload.failedResearcherProgress[0].researcher, "auditor");
  assert.match(handoffPayload.failedResearcherProgress[0].partialFinalText, /Предварительный вывод аудитора/);
  assert.ok(handoffPayload.failedResearcherProgress[0].searches.some(item => item.aspectId === "requested_2"));
  assert.ok(handoffPayload.collectedMessages.some(item =>
    item.message_id === "202" && item.fullTextVerified === true
  ));
  assert.equal(handoffToolsRequiredAspectIds, true);
  assert.match(coordinatorInput, /ДОПОЛНЕНИЕ ПО ПЕРЕДАЧЕ ЭСТАФЕТЫ/);
  assert.match(coordinatorInput, /Дополнительное подтверждение оплаты Gemini API/);
  assert.equal(result.gapClosure.takeover.status, "completed");
  assert.equal(result.gapClosure.takeover.assignedTo, "archivist");
  assert.deepEqual(result.gapClosure.takeover.searchedAspectIds, ["requested_1", "requested_2"]);
  assert.deepEqual(result.gapClosure.takeover.remainingAspectIds, []);
  assert.deepEqual(result.coverage.map(item => item.status), ["verified", "verified"]);
  assert.deepEqual(result.completeness.missingAspectIds, ["requested_1", "requested_2"]);
  assert.equal(result.agents.find(agent => agent.id === "auditor").status, "failed");
});

test("a failed researcher does not trigger takeover when the completed researcher already closed every aspect", async () => {
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      options.beforeModelCall();
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: "Обсуждение подтверждено источниками ID 101 и ID 102.", modelCalls: 1, modelRetries: 0 };
    }
    options.beforeModelCall();
    await options.executeTool("search_chat_messages", { queries: ["обсуждение"] }, {});
    if (options.stage.endsWith("auditor")) {
      await options.executeTool("get_chat_message_contexts", { message_ids: [102] }, {});
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      const error = new Error("Auditor stopped after its source check.");
      error.agentProgress = { partialAnswer: "Промежуточная заметка.", modelCallsAttempted: 1, toolCallsExecuted: 2 };
      throw error;
    }
    await options.executeTool("get_chat_message_contexts", { message_ids: [101, 102] }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Архивист полностью проверил обе исходные реплики.", modelCalls: 1, modelRetries: 0 };
  };

  const result = await runMultiAgentResearch({
    question: "Что обсуждали?",
    chat: {},
    tools,
    executeTool: async (name, args) => {
      if (name === "search_chat_messages") {
        return {
          query_results: [{ query: "обсуждение", matched_count: 2, returned_message_ids: ["101", "102"] }],
          messages: [
            { message_id: "101", author: "@alice", text: "Фрагмент первой реплики", matched_queries: ["обсуждение"] },
            { message_id: "102", author: "@bob", text: "Фрагмент второй реплики", matched_queries: ["обсуждение"] },
          ],
        };
      }
      if (name === "get_chat_message_contexts") {
        return {
          messages: args.message_ids.map(id => ({
            message_id: String(id),
            author: id === 101 ? "@alice" : "@bob",
            text: "Полный текст исходного сообщения " + id,
            text_truncated: false,
          })),
        };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 20_000,
  });

  assert.equal(result.gapClosure.takeover.attempted, false);
  assert.equal(result.gapClosure.takeover.status, "not_needed");
  assert.deepEqual(result.gapClosure.takeover.remainingAspectIds, []);
  assert.equal(result.coverage[0].requiresFollowUp, false);
});

test("multi-agent coordinator quota failure returns a verified-source fallback and preserves role metrics", async () => {
  let receivedCoordinatorOptions;
  const runAgentFn = async options => {
    options.beforeModelCall?.();
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    if (options.stage.endsWith("coordinator")) {
      receivedCoordinatorOptions = options;
      const error = new Error("You exceeded your current quota.");
      error.status = 429;
      error.code = "rate_limited";
      throw error;
    }
    return { text: "Evidence report.", modelCalls: 1, modelRetries: 0 };
  };

  const result = await runMultiAgentResearch({
    question: "Что обсуждали?",
    chat: {},
    tools,
    executeTool: async () => null,
    modelRunner: async () => usageResult(),
    runAgentFn,
  });

  assert.equal(receivedCoordinatorOptions.maxModelRetries, 1,
    "the coordinator gets one bounded retry for transient 5xx errors; hard quota errors are not retried");
  assert.equal(result.coordinatorFallbackUsed, true);
  assert.match(result.text, /Координатор не завершил синтез/u);
  assert.match(result.text, /резервный синтез из отчётов исследователей/u);
  assert.doesNotMatch(result.text, /исходные сообщения, сгруппированные по обязательным аспектам/u);
  assert.equal(result.researchStatus, "partial");
  assert.deepEqual(result.agents.map(agent => agent.status), ["completed", "completed", "failed"]);
  assert.equal(result.agents[2].modelCalls, 1);
  assert.equal(result.agents[2].providerRequests, 1);
  assert.equal(result.agents[2].modelRetries, 0);
  assert.equal(result.semanticAudit.status, "skipped");
  assert.equal(result.semanticAudit.auditAttempted, false);
});
test("multi-agent research requires search and batch context tools", async () => {
  await assert.rejects(
    runMultiAgentResearch({
      question: "Вопрос",
      chat: {},
      tools: [{ name: "search_chat_messages" }],
      executeTool: async () => null,
      modelRunner: async () => usageResult(),
      runAgentFn: async () => ({ text: "unexpected" }),
    }),
    /requires search and batch-context tools/,
  );
});


test("multi-agent mode can use an adaptive planner and passes its plan to both researchers", async () => {
  const researcherPrompts = [];
  let plannerCalls = 0;
  let recoveryPlannerCalls = 0;
  const recoverySearchQueries = [];
  const aspects = [{
    label: "Причины отказа",
    focus: "Почему участники перестали использовать решение.",
    search_terms: ["перестали пользоваться", "не подошло", "отказались"],
    acceptance_criteria: ["Найти прямые объяснения участников."],
  }];
  const tools = [
    { name: "search_chat_messages", parameters: { type: "object", properties: {}, required: [] } },
    { name: "get_chat_message_contexts", parameters: { type: "object", properties: {}, required: [] } },
    { name: "get_chat_message_context", parameters: { type: "object", properties: {}, required: [] } },
  ];
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return {
        text: JSON.stringify({
          sections: [{
            aspect_id: "aspect_1",
            claims: [{
              claim_id: "claim_1",
              text: "Автор сообщения сообщил, что они перестали пользоваться решением.",
              source_ids: ["101"],
              claim_type: "fact",
            }],
            criterion_checks: [{
              criterion_index: 0,
              status: "not_checked",
              claim_ids: [],
            }],
          }],
          overall_limitations: [],
        }),
        modelCalls: 1,
        modelRetries: 0,
      };
    }
    researcherPrompts.push(options.messages[0].content);
    await options.executeTool("search_chat_messages", {
      queries: ["перестали пользоваться"],
      aspect_ids: ["aspect_1"],
    }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: [101] }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Отчёт по причинам отказа.", modelCalls: 1, modelRetries: 0 };
  };
  const result = await runMultiAgentResearch({
    env: {},
    question: "Почему участники перестали использовать решение?",
    chat: { title: "Arc2", message_count: 100, participant_count: 10 },
    tools,
    executeTool: async (name, args = {}) => {
      if (name === "search_chat_messages") {
        const queries = Array.isArray(args.queries) ? args.queries : [];
        recoverySearchQueries.push(...queries);
        return {
          query_results: queries.map(query => ({
            query,
            matched_count: query === "из-за нехватки времени" ? 1 : 1,
            returned_message_ids: query === "из-за нехватки времени" ? ["102"] : ["101"],
          })),
          messages: [
            {
              message_id: "101", author: "@alice", text: "Мы перестали этим пользоваться.",
              matched_queries: ["перестали пользоваться"],
            },
            ...(queries.includes("из-за нехватки времени") ? [{
              message_id: "102", author: "@bob",
              text: "Мы отказались, потому что на это уходило слишком много времени.",
              matched_queries: ["из-за нехватки времени"],
            }] : []),
          ],
        };
      }
      const ids = Array.isArray(args.message_ids) ? args.message_ids.map(String) : ["101"];
      return {
        messages: ids.flatMap(id => {
          if (id === "101") return [{
            message_id: "101", author: "@alice", text: "Мы перестали этим пользоваться.",
            text_truncated: false,
          }];
          if (id === "102") return [{
            message_id: "102", author: "@bob",
            text: "Мы отказались, потому что на это уходило слишком много времени.",
            text_truncated: false,
          }];
          return [];
        }),
      };
    },
    modelRunner: async (_env, input, options) => {
      if (options.stage === "agent-lab-multi-planner") {
        plannerCalls += 1;
        assert.equal(input.response_format.type, "json_object");
        return {
          choices: [{ message: { content: JSON.stringify({
            task_type: "history_research",
            goal: "Установить причины отказа от решения.",
            response_language: "ru",
            aspects,
            global_requirements: ["Не домысливать причины."],
            uncertainties_to_report: ["Отмечать отсутствие прямого объяснения."],
          }) } }],
        };
      }
      if (options.stage === "agent-lab-multi-adaptive-gap-planner") {
        recoveryPlannerCalls += 1;
        const payload = JSON.parse(input.messages[1].content);
        assert.equal(payload.aspects[0].acceptance_criteria.length, 1);
        assert.equal(payload.previous_searches.length, 2);
        assert.equal(payload.researcher_reports.length, 2);
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                queries: [{
                  aspect_id: "aspect_1",
                  query: "из-за нехватки времени",
                  rationale: "В отчётах отмечено отсутствие прямой причины; формулировка проверяет конкретное объяснение.",
                }],
              }),
            },
          }],
          usage: { prompt_tokens: 500, completion_tokens: 80, total_tokens: 580 },
        };
      }
      if (String(options.stage || "").includes("semantic-review")) {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                claims: [{
                  claim_id: "C1",
                  verdict: "supported",
                  source_ids: ["101"],
                  reason: "Исходное сообщение прямо подтверждает прекращение использования.",
                }],
              }),
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
        };
      }
      return usageResult();
    },
    runAgentFn,
    deadlineAt: Date.now() + 20_000,
    enableDynamicPlanner: true,
    enableStructuredCoordinator: true,
    enableAdaptiveRecovery: true,
    includeBenchmarkEvidence: true,
  });

  assert.equal(plannerCalls, 1);
  assert.equal(recoveryPlannerCalls, 1);
  assert.ok(recoverySearchQueries.includes("из-за нехватки времени"));
  assert.ok(result.gapClosure.adaptivePlanner.queries.some(item =>
    item.aspectId === "aspect_1" && item.query === "из-за нехватки времени"
  ));
  assert.ok(result.gapClosure.openedSourceIds.includes("102"));
  assert.ok(result.coverage[0].verifiedSourceIds.includes("102"));
  assert.equal(result.agents[1].id, "gap_planner");
  assert.equal(result.agents[1].planningStatus, "planned");
  assert.equal(result.coordinatorOutputDiagnostics.valid, true);
  assert.equal(result.claimAudit.linkedClaimCount, 1);
  assert.equal(result.semanticAudit.allClaimsSupported, true);
  assert.equal(result.criteriaAudit[0].status, "not_checked");
  assert.equal(result.semanticCoverage.length, 1);
  assert.equal(result.semanticCoverage[0].status, "partial");
  assert.equal(result.benchmarkExport.schemaVersion, 1);
  assert.equal(result.benchmarkExport.mode, "multi_history");
  assert.equal(result.benchmarkExport.question, "Почему участники перестали использовать решение?");
  assert.deepEqual(
    result.benchmarkExport.verifiedSources.map(source => source.message_id),
    ["101", "102"],
  );
  assert.ok(result.benchmarkExport.verifiedSources.every(source => source.verified && !source.text_truncated));
  assert.equal(result.semanticCoverage[0].supportedClaimCount, 1);
  assert.equal(result.semanticCoverage[0].supportedCriteriaCount, 0);
  assert.equal(result.semanticCompleteAspectCount, 0);
  assert.equal(result.taskPlan.aspects[0].id, "aspect_1");
  assert.deepEqual(result.taskPlan.aspects[0].searchTerms, [
    "перестали пользоваться", "не подошло", "отказались",
  ]);
  assert.equal(result.agents[0].id, "planner");
  assert.equal(result.agents[0].planningStatus, "planned");
  assert.equal(researcherPrompts.length, 2);
  assert.ok(researcherPrompts.every(prompt =>
    prompt.includes("перестали пользоваться") && prompt.includes("критерии завершения")
  ));
  assert.ok(researcherPrompts.every(prompt =>
    prompt.includes("общий детерминированный Gap Closure") &&
    !prompt.includes("сделай дополнительный поиск с альтернативной формулировкой именно для этого аспекта")
  ));
});

test("fallback decomposition preserves unfamiliar subquestions when no fixed topic template applies", () => {
  const russian = buildResearchAspects(
    "Что изменилось после решения? Какие аргументы приводили участники? Что осталось нерешённым?"
  );
  assert.deepEqual(russian.map(item => item.id), ["scope", "question_2", "question_3"]);
  assert.match(russian[1].focus, /аргументы/);
  assert.match(russian[2].focus, /нерешённым/);

  const english = buildResearchAspects(
    "What changed after the decision? Which arguments did people bring up? What remains unresolved?"
  );
  assert.deepEqual(english.map(item => item.id), ["scope", "question_2", "question_3"]);
  assert.equal(english[1].label, "Subquestion 2");
});

test("question decomposition preserves separate task, limitation, risk, cost and author obligations", () => {
  const aspects = buildResearchAspects(
    "Найди в истории Arc2 обсуждения создания ИИ-ботов и помощников. " +
    "Какие задачи участники хотели им поручить? " +
    "Какие ограничения, опасения и вопросы оплаты API обсуждали? " +
    "Приведи авторов и подтверждай ключевые выводы исходными сообщениями."
  );
  assert.deepEqual(aspects.map(aspect => aspect.id), [
    "scope", "tasks", "constraints", "risks", "costs", "people",
  ]);
});

test("compound MIB question separates developer statements, verification results and participant feedback", () => {
  const question = "Что участники планировали проверить в отдельной теме для Миба, " +
    "что сообщил разработчик о его состоянии и какая обратная связь прозвучала?";
  const aspects = buildResearchAspects(question);
  assert.deepEqual(aspects.map(aspect => aspect.id), [
    "scope", "people", "outcomes", "feedback",
  ]);
  assert.match(aspects.find(aspect => aspect.id === "people").focus, /разработчик/);
  assert.match(aspects.find(aspect => aspect.id === "feedback").focus, /обратная связь/);
});

test("feedback gap closure prioritizes participant quality terms over generic bot mentions", () => {
  const feedback = buildResearchAspects(
    "Какая обратная связь прозвучала об ошибках и качестве работы Миба?"
  ).find(aspect => aspect.id === "feedback");
  assert.ok(feedback);
  const plan = buildGapClosureQueries(
    [feedback],
    [{ id: feedback.id, requiresFollowUp: true }],
    [{ stats: { coverageSearches: [] } }],
  );
  assert.deepEqual(plan.map(item => item.query), [
    "выдумывает",
    "выдумывает дичь",
    "реалистичность",
    "работоспособность",
  ]);
  assert.ok(plan.every(item => item.aspectId === "feedback"));
});

test("numbered user checklist becomes six independently tracked research aspects", () => {
  const question = [
    "Восстанови по истории отдельные инициативы.",
    "1. Программа для расчёта шанса выпадения в Archero.",
    "2. Шуточный дубль или клон Archero.",
    "3. Офисная LLM для бухгалтерии «ИИ-Олег».",
    "4. Игровой бот-помощник и его ограничения.",
    "5. Расходы на Gemini/API и варианты оплаты.",
    "6. Тестирование и качество ответов.",
  ].join("\n");
  const aspects = buildResearchAspects(question);
  assert.deepEqual(aspects.map(aspect => aspect.id), [
    "requested_1", "requested_2", "requested_3",
    "requested_4", "requested_5", "requested_6",
  ]);
  assert.match(aspects[1].focus, /дубль или клон Archero/);
  assert.match(aspects[4].focus, /Gemini\/API и варианты оплаты/);
});

test("checklist gap closure derives precise conversational aliases from each requested aspect", () => {
  const question = [
    "Восстанови по истории отдельные инициативы.",
    "1. Программа для расчёта шанса выпадения в Archero.",
    "2. Шуточный дубль или клон Archero.",
    "3. Офисная LLM для бухгалтерии «ИИ-Олег».",
    "4. Игровой бот-помощник и его ограничения.",
    "5. Расходы на Gemini/API и варианты оплаты.",
    "6. Тестирование и качество ответов.",
  ].join("\n");
  const aspects = buildResearchAspects(question);
  const coverage = aspects.map(aspect => ({
    id: aspect.id,
    requiresFollowUp: true,
  }));
  const priorSearches = [{
    stats: {
      coverageSearches: aspects.map(aspect => ({
        aspectId: aspect.id,
        query: aspect.focus.slice(0, 45),
      })),
    },
  }];

  const plan = buildGapClosureQueries(aspects, coverage, priorSearches);
  assert.deepEqual(plan.map(item => item.query), [
    "прога на шанс",
    "дубль арчеро",
    "китаец много не жрет",
    "archero_helper_bot",
    "зарубежной карты",
    "поправить бота",
  ]);
  assert.deepEqual(plan.map(item => item.aspectId), aspects.map(aspect => aspect.id));
});

test("generic scope gap closure does not inject MIB-specific search phrases", () => {
  const aspects = buildResearchAspects("Найди основные темы обсуждения.");
  const coverage = aspects.map(aspect => ({ id: aspect.id, requiresFollowUp: true }));
  const plan = buildGapClosureQueries(aspects, coverage, [{ stats: { coverageSearches: [] } }]);
  assert.equal(plan.some(item => item.query === "Проверка бота"), false);
  assert.equal(plan.some(item => item.query === "Миба тестировать"), false);
});

test("automatic gap closure searches multiple participant phrasings for each thin aspect", () => {
  const question = "Что участники планировали проверить в отдельной теме для Миба, что сообщил разработчик о его состоянии и какая обратная связь прозвучала?";
  const aspects = buildResearchAspects(question);
  assert.deepEqual(aspects.map(aspect => aspect.id), ["scope", "people", "outcomes", "feedback"]);
  const coverage = aspects.map(aspect => ({
    id: aspect.id,
    requiresFollowUp: true,
    maxMatchedCount: 1,
    verifiedSourceCount: 1,
    evidenceDepth: "single_source",
  }));
  const plan = buildGapClosureQueries(aspects, coverage, [{
    stats: { coverageSearches: [] },
  }]);

  assert.equal(plan.length, 8);
  assert.deepEqual(
    plan.filter(item => item.aspectId === "scope").map(item => item.query),
    ["Проверка бота", "Миба тестировать"],
  );
  assert.deepEqual(
    plan.filter(item => item.aspectId === "people").map(item => item.query),
    ["разработчик", "создатель"],
  );
  assert.deepEqual(
    plan.filter(item => item.aspectId === "outcomes").map(item => item.query),
    ["реалистичность", "работоспособность"],
  );
  assert.deepEqual(
    plan.filter(item => item.aspectId === "feedback").map(item => item.query),
    ["выдумывает", "выдумывает дичь"],
  );
});

test("gap closure opens sources round-robin so dense early aspects cannot starve later items", async () => {
  const question = [
    "Восстанови по истории отдельные инициативы.",
    "1. Программа для расчёта шанса выпадения в Archero.",
    "2. Шуточный дубль или клон Archero.",
    "3. Офисная LLM для бухгалтерии «ИИ-Олег».",
    "4. Игровой бот-помощник и его ограничения.",
    "5. Расходы на Gemini/API и варианты оплаты.",
    "6. Тестирование и качество ответов.",
  ].join("\n");
  const aspects = buildResearchAspects(question);
  const initialQueries = aspects.map((_aspect, index) => "initial aspect " + (index + 1));
  const sourceAspectById = new Map();
  const openedIds = [];
  let nextId = 1000;

  const makeSources = (aspectIndex, count) => Array.from({ length: count }, () => {
    const id = String(++nextId);
    sourceAspectById.set(id, aspectIndex);
    return id;
  });

  const initialSourceIds = aspects.map((_aspect, index) => makeSources(index, index === 0 ? 8 : 2));
  const gapSourceIds = aspects.map((_aspect, index) => makeSources(index, index === 0 ? 8 : 2));

  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: aspects.map(aspect => "### [" + aspect.id + "] " + aspect.label + "\nПроверено.").join("\n\n"), modelCalls: 1 };
    }
    await options.executeTool("search_chat_messages", { queries: initialQueries }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Независимый журнал поиска.", modelCalls: 1 };
  };

  const result = await runMultiAgentResearch({
    question,
    chat: { title: "Arc2" },
    tools,
    executeTool: async (name, args, metadata = {}) => {
      if (name === "search_chat_messages") {
        const isGap = Boolean(metadata.gapClosure);
        const idsByAspect = isGap ? gapSourceIds : initialSourceIds;
        return {
          query_results: args.queries.map((query, index) => ({
            query,
            matched_count: idsByAspect[index].length,
            returned_message_ids: idsByAspect[index],
          })),
          messages: args.queries.flatMap((query, index) =>
            idsByAspect[index].map(id => ({
              message_id: id,
              author: "@participant" + (index + 1),
              text: "Исходное сообщение по пункту " + (index + 1) + ", источник " + id,
              matched_queries: [query],
            }))
          ),
        };
      }
      if (name === "get_chat_message_contexts") {
        openedIds.push(...args.message_ids.map(String));
        return {
          messages: args.message_ids.map(id => ({
            message_id: String(id),
            author: "@participant" + (sourceAspectById.get(String(id)) + 1),
            text: "Полный исходный текст по пункту " +
              (sourceAspectById.get(String(id)) + 1) + ", источник " + id,
            text_truncated: false,
          })),
        };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });

  assert.equal(result.gapClosure.attempted, true);
  assert.equal(result.gapClosure.contextCalls, 1);
  assert.equal(openedIds.length, 15);
  const openedAspectIds = new Set(openedIds.map(id => sourceAspectById.get(id)));
  assert.deepEqual([...openedAspectIds].sort(), [0, 1, 2, 3, 4, 5]);
  for (let aspectIndex = 0; aspectIndex < 6; aspectIndex++) {
    assert.ok(openedIds.some(id => sourceAspectById.get(id) === aspectIndex));
  }
});

test("aspect completeness adds an explicit gap instead of silently dropping a requested item", () => {
  const aspects = [
    { id: "requested_1", label: "Пункт 1: калькулятор шансов" },
    { id: "requested_2", label: "Пункт 2: шуточный клон" },
  ];
  const result = ensureAspectCoverage(
    "### [requested_1] Пункт 1: калькулятор шансов\nID 47044 подтверждает запрос.",
    aspects,
    [
      { id: "requested_1", status: "verified" },
      { id: "requested_2", status: "unverified" },
    ],
  );
  assert.deepEqual(result.missingAspectIds, ["requested_2"]);
  assert.equal(result.checkedAspectCount, 1);
  assert.match(result.text, /### Пункт 1: калькулятор шансов/);
  assert.match(result.text, /### Пункт 2: шуточный клон/);
  assert.match(result.text, /Совпадения найдены, но полные исходные сообщения не были проверены/);
  assert.doesNotMatch(result.text, /\[requested_1\]/);
});


test("aspect completeness accepts plain requested_N headings and label-only headings", () => {
  const aspects = [
    { id: "requested_1", label: "Пункт 1: калькулятор шансов" },
    { id: "requested_2", label: "Пункт 2: расходы на Gemini" },
    { id: "requested_3", label: "Пункт 3: тестирование качества" },
  ];
  const result = ensureAspectCoverage(
    [
      "### requested_1: Пункт 1: калькулятор шансов",
      "ID 47044 подтверждает первую тему.",
      "### requested_2: Пункт 2: расходы на Gemini",
      "ID 47552 подтверждает вторую тему.",
      "### Пункт 3: тестирование качества",
      "Третий пункт тоже раскрыт.",
    ].join("\n"),
    aspects,
    aspects.map(aspect => ({ id: aspect.id, status: "verified" })),
  );
  assert.deepEqual(result.missingAspectIds, []);
  assert.equal(result.checkedAspectCount, 3);
  assert.equal(result.totalAspectCount, 3);
  assert.match(result.text, /^### Пункт 1: калькулятор шансов$/m);
  assert.match(result.text, /^### Пункт 2: расходы на Gemini$/m);
  assert.match(result.text, /^### Пункт 3: тестирование качества$/m);
  assert.doesNotMatch(result.text, /requested_\d/);
});

test("verified sources for each explicit checklist item are all handed to the coordinator with their aspect labels", async () => {
  const question = [
    "Восстанови шесть направлений.",
    "1. Калькулятор шанса выпадения.",
    "2. Шуточный клон Archero.",
    "3. Офисная LLM «ИИ-Олег».",
    "4. Игровой помощник.",
    "5. Стоимость API и токенов.",
    "6. Качество и тестирование.",
  ].join("\n");
  const aspects = buildResearchAspects(question);
  const records = [
    ["47044", "@mullerproduct", "А можешь собрать прогу на шанс выпадения в арчеро?", 0],
    ["47046", "@mullerproduct", "Может дубль арчеро создать? Чисто фор фан", 1],
    ["47116", "@CABBA1", "Олег это отдельная LLM для бухгалтерии.", 2],
    ["44885", "@CABBA1", "Советник — игровой помощник по Archero 2.", 3],
    ["47529", "@CABBA1", "Расходы на API составили около 0.56 доллара.", 4],
    ["47534", "@CABBA1", "Обсуждали стоимость запросов и токенов.", 4],
    ["47552", "@CABBA1", "Можно оплатить через криптовалютную карту.", 4],
    ["47616", "@DivineWukong", "Выдумывает дичь.", 5],
  ];
  let coordinatorInput = "";
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      coordinatorInput = options.messages[1].content;
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return {
        text: aspects.map(aspect => "### [" + aspect.id + "] " + aspect.label + "\nПункт проверен.").join("\n\n"),
        modelCalls: 1,
        modelRetries: 0,
      };
    }
    await options.executeTool("search_chat_messages", {
      queries: aspects.map(aspect => aspect.focus.slice(0, 45)),
    }, {});
    await options.executeTool("get_chat_message_contexts", {
      message_ids: records.map(record => Number(record[0])),
    }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Независимый отчёт по шести пунктам.", modelCalls: 1, modelRetries: 0 };
  };
  const result = await runMultiAgentResearch({
    question,
    chat: {},
    tools,
    executeTool: async (name, args, metadata = {}) => {
      if (name === "search_chat_messages") {
        if (args.aspect_ids) {
          return { query_results: args.queries.map(query => ({
            query, matched_count: 0, returned_message_ids: [],
          })), messages: [] };
        }
        const queryResults = args.queries.map((query, index) => {
          const aspectIndex = metadata.gapClosure
            ? aspects.findIndex(aspect => String(aspect.focus || "").startsWith(String(query)))
            : index;
          const matchingRecords = records.filter(record => record[3] === aspectIndex);
          return {
            query,
            matched_count: matchingRecords.length,
            returned_message_ids: matchingRecords.map(record => record[0]),
          };
        });
        return {
          query_results: queryResults,
          messages: queryResults.flatMap(item => {
            const matchingRecords = records.filter(record =>
              item.returned_message_ids.includes(record[0])
            );
            return matchingRecords.map(record => ({
              message_id: record[0],
              author: record[1],
              text: record[2],
              matched_queries: [item.query],
            }));
          }),
        };
      }
      if (name === "get_chat_message_contexts") {
        return { messages: args.message_ids.map(id => {
          const item = records.find(record => record[0] === String(id));
          return { message_id: String(id), author: item[1], text: item[2], text_truncated: false };
        }) };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });
  for (const record of records) assert.ok(coordinatorInput.includes("ID " + record[0]));
  assert.match(coordinatorInput, /Аспекты: \[requested_5\] Пункт 5/);
  assert.equal(result.completeness.totalAspectCount, 6);
  assert.deepEqual(result.completeness.missingAspectIds, [
    "requested_1", "requested_2", "requested_3", "requested_4", "requested_5", "requested_6",
  ]);
  assert.equal(result.completeness.evidenceCompleteAspectCount, 1);
  assert.deepEqual(result.completeness.evidenceIncompleteAspectIds, [
    "requested_1", "requested_2", "requested_3", "requested_4", "requested_6",
  ]);
  assert.equal(result.researchStatus, "partial");
});

test("gap closure spends spare search phrases on thin single-source checklist aspects", () => {
  const question = [
    "Восстанови по истории отдельные инициативы.",
    "1. Программа для расчёта шанса выпадения в Archero.",
    "2. Шуточный дубль или клон Archero.",
    "3. Офисная LLM для бухгалтерии «ИИ-Олег».",
    "4. Игровой бот-помощник и его ограничения.",
    "5. Расходы на Gemini/API и варианты оплаты.",
    "6. Тестирование и качество ответов.",
  ].join("\n");
  const aspects = buildResearchAspects(question);
  const coverage = aspects.map(aspect => ({
    id: aspect.id,
    requiresFollowUp: aspect.id === "requested_2" || aspect.id === "requested_5",
    maxMatchedCount: 1,
    verifiedSourceCount: 1,
    evidenceDepth: "single_source",
  }));
  const priorSearches = [{
    stats: {
      coverageSearches: aspects.map(aspect => ({
        aspectId: aspect.id,
        query: aspect.focus.slice(0, 45),
      })),
    },
  }];

  const plan = buildGapClosureQueries(aspects, coverage, priorSearches);
  assert.deepEqual(
    plan.filter(item => item.aspectId === "requested_2").map(item => item.query),
    ["дубль арчеро", "фор фан"],
  );
  assert.deepEqual(
    plan.filter(item => item.aspectId === "requested_5").map(item => item.query),
    ["зарубежной карты", "криптокарточка"],
  );
  assert.ok(plan.length <= 8);
});

test("coordinator citation validation rejects IDs and quotes absent from opened source messages", () => {
  const sources = new Map([
    ["101", {
      message_id: "101",
      author: "@alice",
      text: "Советник, бот отвечает только на вопросы об игре.",
      verified: true,
    }],
  ]);
  const result = validateCoordinatorEvidence(
    "Подтверждённый источник: ID 101, цитата «бот отвечает только на вопросы об игре». " +
    "Непроверенная ссылка: ID 99999. Непроверенная цитата: «бот умеет всё на свете».",
    sources,
  );
  assert.match(result.text, /ID 101/);
  assert.doesNotMatch(result.text, /ID 99999/);
  assert.match(result.text, /ID не подтверждён/);
  assert.match(result.text, /цитата не подтверждена/);
  assert.deepEqual(result.invalidIds, ["99999"]);
  assert.equal(result.invalidQuoteCount, 1);
  assert.equal(result.checkedSourceCount, 1);
  assert.equal(result.allCitationsVerified, false);
});

test("coordinator citation validation handles nested guillemets without rejecting a valid source quote", () => {
  const sources = new Map([
    ["101", {
      message_id: "101",
      author: "@alice",
      text: "Спросить: «Советник, «можешь помочь» или через @archero_helper_bot».",
      verified: true,
    }],
  ]);
  const answer = "В объявлении указано: ID 101, автор: @alice — «Спросить: «Советник, «можешь помочь» или через @archero_helper_bot»».";
  const result = validateCoordinatorEvidence(answer, sources);
  assert.equal(result.invalidIds.length, 0);
  assert.equal(result.invalidQuoteCount, 0);
  assert.equal(result.allCitationsVerified, true);
  assert.ok(result.text.includes("«Советник, «можешь помочь»"));
});

test("claim traceability requires a verified ID and exact author in the same factual sentence", () => {
  const sources = new Map([
    ["101", { message_id: "101", author: "@alice", text: "Предложили игрового помощника.", verified: true }],
    ["102", { message_id: "102", author: "@bob", text: "Уточнили назначение помощника.", verified: true }],
  ]);
  const result = auditClaimTraceability([
    "Участник предложил игрового помощника: ID 101, автор: @alice.",
    "Другой участник уточнил назначение: ID 102, автор: @bob.",
    "Позже проект перешёл в разработку.",
    "Второе сообщение приписано неверному автору: ID 102, автор: @alice.",
    "По проверенным формулировкам дальнейший результат не найден.",
  ].join("\n"), sources);

  assert.equal(result.auditType, "source_traceability");
  assert.equal(result.checkedClaimCount, 4);
  assert.equal(result.linkedClaimCount, 2);
  assert.equal(result.unlinkedClaimCount, 2);
  assert.equal(result.traceabilityPercent, 50);
  assert.equal(result.allClaimsTraceable, false);
  assert.equal(result.semanticSupportVerified, false);
  assert.deepEqual(result.unlinkedClaims.map(item => item.reason), [
    "missing_source_id",
    "author_mismatch",
  ]);
});

test("claim traceability keeps punctuation inside nested Russian quotes with the trailing source citation", () => {
  const sources = new Map([
    ["47554", {
      message_id: "47554",
      author: "@CABBA1",
      text: "И вам если че не нужно вечно тегать сообщение бота, чтоб что-то спросить. Можно просто обратиться к нему на «Советник».",
      verified: true,
    }],
  ]);
  const answer = "Можно обратиться к помощнику без постоянного тегирования — цитата «И вам если че не нужно вечно тегать сообщение бота, чтоб что-то спросить. Можно просто обратиться к нему на «Советник»» (ID 47554, автор: @CABBA1).";
  const result = auditClaimTraceability(answer, sources);

  assert.equal(result.checkedClaimCount, 1);
  assert.equal(result.linkedClaimCount, 1);
  assert.equal(result.unlinkedClaimCount, 0);
  assert.deepEqual(result.claims[0].sourceIds, ["47554"]);
  assert.deepEqual(result.claims[0].verifiedSourceIds, ["47554"]);
});

test("claim audit does not exempt an unsupported negative statement as a search notice", () => {
  const sources = new Map([
    ["101", { message_id: "101", author: "@alice", text: "Обсуждали риск задержки.", verified: true }],
  ]);
  const result = auditClaimTraceability(
    "Рисков не было.",
    sources,
  );
  assert.equal(result.checkedClaimCount, 1);
  assert.equal(result.unlinkedClaimCount, 1);
  assert.equal(result.unlinkedClaims[0].reason, "missing_source_id");
});

test("Russian validation notes are excluded from factual claim traceability", () => {
  const result = auditClaimTraceability(
    "Примечание: неподтверждённые ссылки или цитаты помечены; они не прошли сверку с открытыми исходными сообщениями.",
    new Map(),
  );
  assert.equal(result.checkedClaimCount, 0);
  assert.equal(result.unlinkedClaimCount, 0);
  assert.equal(result.allClaimsTraceable, true);
});

test("coordinator quote validation rejects a quote found only in a different cited message", () => {
  const sources = new Map([
    ["101", { message_id: "101", author: "@alice", text: "Это первый отдельный проект.", verified: true }],
    ["102", { message_id: "102", author: "@bob", text: "Это только второй отдельный проект.", verified: true }],
  ]);
  const result = validateCoordinatorEvidence(
    "Для первого проекта: ID 101, автор: @alice — «Это только второй отдельный проект».",
    sources,
  );
  assert.equal(result.invalidIds.length, 0);
  assert.equal(result.invalidQuoteCount, 1);
  assert.match(result.text, /цитата не подтверждена источником с указанным ID/);
  assert.equal(result.allCitationsVerified, false);
});

test("coverage ledger is built from aspect search results and fully opened message contexts", async () => {
  const question =
    "Найди в истории создание ботов. Какие задачи им хотели поручить? Какие ограничения обсуждали?";
  const expectedIds = ["101", "102", "103"];
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      const input = options.messages[1].content;
      assert.match(input, /ФАКТИЧЕСКИЙ ЖУРНАЛ ПОКРЫТИЯ/);
      assert.match(options.messages[0].content, /Не считай совпадение формулировок независимым подтверждением/);
      assert.match(options.messages[0].content, /если конфликт не разрешён источниками/);
      assert.match(input, /"distinctAuthorCount":1/);
      assert.match(input, /БАНК ПОЛНОСТЬЮ ОТКРЫТЫХ ИСХОДНЫХ СООБЩЕНИЙ/);
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return {
        text: "Основная тема подтверждена: ID 101, автор: @alice — «Обсуждали создание ботов».",
        modelCalls: 1,
        modelRetries: 0,
      };
    }
    assert.match(options.messages[0].content, /для широкого обобщения требуются источники разных участников/);
    assert.match(options.messages[0].content, /aspect_ids обязателен даже при поиске только одного аспекта/);
    const searchTool = options.tools.find(tool => tool.name === "search_chat_messages");
    assert.ok(searchTool.parameters.required.includes("aspect_ids"));
    await options.executeTool("search_chat_messages", {
      queries: ["боты", "задачи", "ограничения"],
    }, {});
    await options.executeTool("get_chat_message_contexts", {
      message_ids: expectedIds.map(Number),
    }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Отчёт с найденными источниками ID 101, 102, 103.", modelCalls: 1, modelRetries: 0 };
  };

  const result = await runMultiAgentResearch({
    question,
    chat: { title: "Arc2", message_count: 1098, participant_count: 23 },
    tools,
    executeTool: async name => {
      if (name === "search_chat_messages") {
        const queries = ["боты", "задачи", "ограничения"];
        return {
          query_results: queries.map((query, index) => ({
            query,
            matched_count: [12, 4, 2][index],
            returned_message_ids: [expectedIds[index]],
          })),
          messages: [
            { message_id: "101", author: "@alice", text: "Создание ботов", matched_queries: ["боты"] },
            { message_id: "102", author: "@bob", text: "Задачи для помощника", matched_queries: ["задачи"] },
            { message_id: "103", author: "@carol", text: "Ограничения бота", matched_queries: ["ограничения"] },
          ],
        };
      }
      if (name === "get_chat_message_contexts") {
        return {
          messages: [
            { message_id: "101", author: "@alice", text: "Обсуждали создание ботов.", date: "2026-12-01T10:00:00.000Z" },
            { message_id: "102", author: "@bob", text: "Хотели поручить боту задачи помощника.", date: "2026-12-02T10:00:00.000Z" },
            { message_id: "103", author: "@carol", text: "У бота были ограничения по функциям.", date: "2026-12-03T10:00:00.000Z" },
          ],
        };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 3_000,
  });

  assert.deepEqual(result.coverage.map(item => item.status), ["verified", "verified", "verified"]);
  assert.deepEqual(result.coverage.map(item => item.verifiedSourceIds), [["101"], ["102"], ["103"]]);
  assert.deepEqual(result.citationValidation.invalidIds, []);
  assert.equal(result.citationValidation.invalidQuoteCount, 0);
  assert.deepEqual(result.citationValidation.invalidAuthors, []);
  assert.equal(result.citationValidation.allCitationsVerified, true);
  assert.equal(result.citationValidation.checkedSourceCount, 3);
  assert.equal(result.claimAudit.checkedClaimCount, 1);
  assert.equal(result.claimAudit.linkedClaimCount, 1);
  assert.equal(result.claimAudit.unlinkedClaimCount, 0);
  assert.equal(result.claimAudit.traceabilityPercent, 100);
  assert.equal(result.claimAudit.semanticSupportVerified, false);
});


test("coverage refuses to associate query results returned in a different aspect order", async () => {
  const question = "Найди создание ботов. Какие задачи им хотели поручить? Какие ограничения обсуждали?";
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      const ledger = JSON.parse(options.messages[1].content.match(/ФАКТИЧЕСКИЙ ЖУРНАЛ ПОКРЫТИЯ[^\n]*\n(\[[^\n]+\])/)[1]);
      assert.deepEqual(ledger.map(item => item.status), ["not_checked", "not_checked", "not_checked"]);
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: "Найдено несколько источников, но покрытие не подтверждено.", modelCalls: 1, modelRetries: 0 };
    }
    await options.executeTool("search_chat_messages", {
      queries: ["боты", "задачи", "ограничения"],
    }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: [101] }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Исследовательский отчёт.", modelCalls: 1, modelRetries: 0 };
  };
  const result = await runMultiAgentResearch({
    question,
    chat: {},
    tools,
    executeTool: async name => {
      if (name === "search_chat_messages") {
        return {
          query_results: ["ограничения", "задачи", "боты"].map(query => ({
            query,
            matched_count: 1,
            returned_message_ids: ["101"],
          })),
          messages: [{
            message_id: "101",
            author: "@alice",
            text: "Совпадение по теме ботов",
            matched_queries: ["боты"],
          }],
        };
      }
      return {
        messages: [{
          message_id: "101",
          author: "@alice",
          text: "Полный исходный текст о ботах.",
        }],
      };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });
  assert.deepEqual(result.coverage.map(item => item.status), ["not_checked", "not_checked", "not_checked"]);
  const rejectedMappings = result.sourceDiagnostics.invalidSearchMappingDetails
    .filter(item => item.reason === "normalized_query_order_mismatch");
  const initialSearchMappings = rejectedMappings.filter(item =>
    item.requestedQueryCount === 3 &&
    item.providedAspectIdCount === 3 &&
    item.returnedQueryCount === 3
  );
  assert.ok(initialSearchMappings.length >= 2);
});


test("citation validation accepts ellipsis excerpts and checks the cited author against the source", () => {
  const sources = new Map([
    ["101", {
      message_id: "101",
      author: "@alice",
      text: "Советник отвечает только по игре, помогает со статистикой и сводками чата.",
      verified: true,
    }],
  ]);
  const result = validateCoordinatorEvidence(
    "Подтверждено: ID 101, автор: @bob — «Советник отвечает только по игре… и сводками чата».",
    sources,
  );
  assert.equal(result.invalidIds.length, 0);
  assert.equal(result.invalidQuoteCount, 0);
  assert.equal(result.invalidAuthors.length, 1);
  assert.deepEqual(result.invalidAuthors[0], {
    messageId: "101",
    claimedAuthor: "@bob",
    sourceAuthor: "@alice",
  });
  assert.match(result.text, /ID 101, автор: @alice/);
  assert.doesNotMatch(result.text, /ID 101, автор: @bob/);
  assert.equal(result.allCitationsVerified, false);
});

test("adequate multi-source evidence is complete even when only one investigator found the aspect", async () => {
  const question = "Найди обсуждение игрового помощника.";
  const ids = ["401", "402", "403", "404", "405", "406", "407"];
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: "Есть шесть проверенных сообщений.", modelCalls: 1 };
    }

    const isArchivist = options.stage.endsWith("archivist");
    await options.executeTool("search_chat_messages", {
      queries: ["найди обсуждение игрового помощника"],
      aspect_ids: ["scope"],
    }, {});
    if (isArchivist) {
      await options.executeTool("get_chat_message_contexts", {
        message_ids: ids.map(Number),
      }, {});
    }
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Независимый отчёт.", modelCalls: 1 };
  };

  const result = await runMultiAgentResearch({
    question,
    chat: {},
    tools,
    executeTool: async (name, args, metadata = {}) => {
      if (name === "search_chat_messages") {
        const isArchivist = metadata.agent === "archivist";
        return {
          query_results: [{
            query: args.queries[0],
            matched_count: isArchivist ? ids.length : 0,
            returned_message_ids: isArchivist ? ids : [],
          }],
          messages: isArchivist ? ids.map((id, index) => ({
            message_id: id,
            author: index === 6 ? "MIB" : "@participant" + index,
            sender_type: index === 6 ? "bot" : "user",
            text: "Полное сообщение об игровом помощнике " + id,
            matched_queries: [args.queries[0]],
          })) : [],
        };
      }
      if (name === "get_chat_message_contexts") {
        return {
          messages: args.message_ids.map(id => {
            const index = ids.indexOf(String(id));
            return {
              message_id: String(id),
              author: index === 6 ? "MIB" : "@participant" + index,
              sender_type: index === 6 ? "bot" : "user",
              text: "Полное сообщение об игровом помощнике " + id,
            };
          }),
        };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });

  assert.deepEqual(result.coverage[0].researchersWithHits, ["archivist"]);
  assert.equal(result.coverage[0].verifiedSourceCount, 7);
  assert.equal(result.coverage[0].distinctAuthorCount, 6);
  assert.equal(result.coverage[0].distinctHumanAuthorCount, 6);
  assert.equal(result.coverage[0].verifiedHumanSourceCount, 6);
  assert.equal(result.coverage[0].verifiedBotSourceCount, 1);
  assert.equal(result.coverage[0].hasIndependentAuthorSupport, true);
  assert.equal(result.coverage[0].evidenceDepth, "multiple_sources");
  assert.equal(result.coverage[0].requiresFollowUp, false);
  assert.equal(result.completeness.evidenceCompleteAspectCount, 1);
});

test("coordinator evidence selection prefers independent human authors over a bot message", () => {
  const evidence = new Map([
    ["101", { message_id: "101", author: "@alice", sender_type: "user", text: "Human source A", verified: true }],
    ["102", { message_id: "102", author: "MIB", sender_type: "bot", text: "Bot source", verified: true }],
    ["103", { message_id: "103", author: "@bob", sender_type: "user", text: "Human source B", verified: true }],
  ]);
  const aspectMap = new Map([
    ["101", new Set(["scope"])],
    ["102", new Set(["scope"])],
    ["103", new Set(["scope"])],
  ]);
  const bank = getCoordinatorEvidenceBank(
    evidence,
    aspectMap,
    [{ id: "scope", label: "Тема" }],
    2,
  );
  assert.deepEqual(bank.map(item => item.message_id), ["101", "103"]);
  assert.ok(bank.every(item => item.sender_type === "user"));
});

test("coverage exposes evidence depth separately from source verification", async () => {
  const question = "Найди создание ботов. Какие задачи им хотели поручить?";
  const ids = ["201", "202"];
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: "Два подтверждённых сообщения: ID 201, автор: @alice.", modelCalls: 1, modelRetries: 0 };
    }
    await options.executeTool("search_chat_messages", { queries: ["боты", "задачи"] }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: ids.map(Number) }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Отчёт.", modelCalls: 1, modelRetries: 0 };
  };
  const result = await runMultiAgentResearch({
    question,
    chat: {},
    tools,
    executeTool: async name => {
      if (name === "search_chat_messages") {
        return {
          query_results: [
            { query: "боты", matched_count: 2, returned_message_ids: ["201"] },
            { query: "задачи", matched_count: 1, returned_message_ids: ["202"] },
          ],
          messages: [
            { message_id: "201", author: "@alice", text: "Создали бота", matched_queries: ["боты"] },
            { message_id: "202", author: "@bob", text: "Задачи помощника", matched_queries: ["задачи"] },
          ],
        };
      }
      return {
        messages: [
          { message_id: "201", author: "@alice", text: "Создали игрового бота." },
          { message_id: "202", author: "@bob", text: "Хотели поручить задачи помощника." },
        ],
      };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });
  assert.deepEqual(result.coverage.map(item => item.status), ["verified", "verified"]);
  assert.deepEqual(result.coverage.map(item => item.evidenceDepth), ["single_source", "single_source"]);
  assert.deepEqual(result.coverage.map(item => item.verifiedSourceCount), [1, 1]);
  assert.deepEqual(result.coverage.map(item => item.distinctAuthorCount), [1, 1]);
  assert.deepEqual(result.coverage.map(item => item.hasIndependentAuthorSupport), [false, false]);
  assert.deepEqual(result.coverage.map(item => item.thinEvidence), [true, true]);
  assert.deepEqual(result.coverage.map(item => item.verifiedByResearchers.length), [2, 2]);
  assert.equal(result.sourceDiagnostics.searchCalls, 3);
  assert.equal(result.gapClosure.attempted, true);
  assert.equal(result.sourceDiagnostics.uniqueSearchHitCount, 2);
  assert.equal(result.sourceDiagnostics.fullyOpenedSourceCount, 2);
});

test("gap closure searches only thin aspects and maps new sources to their exact aspect IDs", async () => {
  const question = "Найди создание ботов. Какие задачи им хотели поручить?";
  const openedIds = [];
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      const input = options.messages[1].content;
      assert.match(input, /ID 203/);
      assert.match(input, /ID 204/);
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return {
        text: "По теме есть несколько источников: ID 203, автор: @alice; по задачам ID 204, автор: @bob.",
        modelCalls: 1,
        modelRetries: 0,
      };
    }
    await options.executeTool("search_chat_messages", { queries: ["боты", "задачи"] }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: [201, 202] }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Найдены первые источники.", modelCalls: 1, modelRetries: 0 };
  };

  const result = await runMultiAgentResearch({
    question,
    chat: { title: "Arc2" },
    tools,
    executeTool: async (name, args) => {
      if (name === "search_chat_messages") {
        if (args.queries[0] === "боты") {
          return {
            query_results: [
              { query: "боты", matched_count: 3, returned_message_ids: ["201"] },
              { query: "задачи", matched_count: 3, returned_message_ids: ["202"] },
            ],
            messages: [
              { message_id: "201", author: "@alice", text: "Обсуждали создание ботов", matched_queries: ["боты"] },
              { message_id: "202", author: "@bob", text: "Задачи для бота", matched_queries: ["задачи"] },
            ],
          };
        }
        const isTaskQuery = query => ["программа", "скрипт", "расчет", "функция"].includes(query);
        const queryResults = args.queries.map(query => ({
          query,
          matched_count: 1,
          returned_message_ids: [isTaskQuery(query) ? "204" : "203"],
        }));
        return {
          query_results: queryResults,
          messages: [
            {
              message_id: "203",
              author: "@alice",
              text: "Обсуждали игрового помощника и его назначение.",
              matched_queries: args.queries.filter(query => !isTaskQuery(query)),
            },
            {
              message_id: "204",
              author: "@bob",
              text: "Хотели поручить помощнику расчёт вероятности выпадения предметов.",
              matched_queries: args.queries.filter(isTaskQuery),
            },
          ],
        };
      }
      if (name === "get_chat_message_contexts") {
        openedIds.push(...args.message_ids.map(String));
        return {
          messages: args.message_ids.map(id => ({
            message_id: String(id),
            author: id === 201 || id === 203 ? "@alice" : "@bob",
            text: id === 203
              ? "Обсуждали игрового помощника и его назначение."
              : id === 204
                ? "Хотели поручить помощнику расчёт вероятности выпадения предметов."
                : id === 201
                  ? "Участники обсуждали создание ботов."
                  : "Участники обсуждали задачи для игрового бота.",
          })),
        };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });

  assert.equal(result.gapClosure.attempted, true);
  assert.equal(result.gapClosure.searchCalls, 1);
  assert.equal(result.gapClosure.contextCalls, 1);
  assert.deepEqual(result.gapClosure.aspects, ["scope", "tasks"]);
  assert.ok(openedIds.includes("203"));
  assert.ok(openedIds.includes("204"));
  assert.deepEqual(result.coverage.map(item => item.verifiedSourceCount), [2, 2]);
  assert.deepEqual(result.coverage.map(item => item.evidenceDepth), ["multi_researcher", "multi_researcher"]);
  assert.equal(result.sourceDiagnostics.searchCalls, 3);
});

test("coordinator source bank reserves evidence for sparse aspects before filling the cap", async () => {
  const question = "Найди создание ботов. Какие задачи им хотели поручить?";
  const scopeIds = Array.from({ length: 32 }, (_, index) => String(100 + index));
  let coordinatorInput = "";
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      coordinatorInput = options.messages[1].content;
      assert.match(coordinatorInput, /АУДИТ ДОПОЛНИТЕЛЬНОГО ПОИСКА/);
      assert.match(coordinatorInput, /"openedSourceIds":\["901"\]/);
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return {
        text: "По теме и задачам есть проверенные сообщения.",
        modelCalls: 1,
        modelRetries: 0,
      };
    }
    await options.executeTool("search_chat_messages", { queries: ["боты", "задачи"] }, {});
    await options.executeTool("get_chat_message_contexts", {
      message_ids: [...scopeIds.slice(0, 14), "900"].map(Number),
    }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Отчёт.", modelCalls: 1, modelRetries: 0 };
  };

  const result = await runMultiAgentResearch({
    question,
    chat: {},
    tools,
    executeTool: async (name, args) => {
      if (name === "search_chat_messages") {
        if (args.queries[0] === "боты") {
          const messages = scopeIds.map(id => ({
            message_id: id,
            author: "@alice",
            text: "Обсуждение создания игрового бота " + id,
            matched_queries: ["боты"],
          }));
          messages.push({
            message_id: "900",
            author: "@bob",
            text: "Задачи для бота",
            matched_queries: ["задачи"],
          });
          return {
            query_results: [
              { query: "боты", matched_count: 32, returned_message_ids: scopeIds },
              { query: "задачи", matched_count: 1, returned_message_ids: ["900"] },
            ],
            messages,
          };
        }
        const queryResults = args.queries.map(query => ({
          query,
          matched_count: query === "программа" ? 1 : 0,
          returned_message_ids: query === "программа" ? ["901"] : [],
        }));
        return {
          query_results: queryResults,
          messages: args.queries.includes("программа") ? [{
            message_id: "901",
            author: "@bob",
            text: "Предложили отдельную программу для расчётов.",
            matched_queries: ["программа"],
          }] : [],
        };
      }
      if (name === "get_chat_message_contexts") {
        return {
          messages: args.message_ids.map(id => ({
            message_id: String(id),
            author: id >= 900 ? "@bob" : "@alice",
            text: id === 900
              ? "Участники обсуждали задачи для игрового бота."
              : id === 901
                ? "Предложили отдельную программу для расчётов."
                : "Обсуждение создания игрового бота " + id + ".",
          })),
        };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });

  assert.match(coordinatorInput, /ID 900/);
  assert.match(coordinatorInput, /ID 901/);
  assert.equal(result.coverage[1].verifiedSourceCount, 2);
  assert.equal(result.sourceDiagnostics.uniqueSearchHitCount, 34);
  assert.equal(result.citationValidation.checkedSourceCount, 16);
});

test("coordinator evidence bank balances timeline coverage with distinct authors", () => {
  const records = [
    ["100", "@alice"], ["101", "@alice"], ["102", "@bob"], ["103", "@alice"],
    ["104", "@carol"], ["105", "@dave"], ["106", "@erin"], ["107", "@frank"],
  ];
  const evidence = new Map(records.map(([id, author]) => [id, {
    message_id: id,
    author,
    text: "Проверенное сообщение " + id,
    verified: true,
  }]));
  const aspectMap = new Map(records.map(([id]) => [id, new Set(["scope"])]));
  const bank = getCoordinatorEvidenceBank(
    evidence,
    aspectMap,
    [{ id: "scope", label: "Основная тема" }],
    4,
  );

  assert.deepEqual(bank.map(message => message.message_id), ["100", "102", "105", "107"]);
  assert.equal(new Set(bank.map(message => message.author)).size, 4);

  const singleAuthor = new Map(records.slice(0, 5).map(([id]) => [id, {
    message_id: id,
    author: "@alice",
    text: "Проверенное сообщение " + id,
    verified: true,
  }]));
  const singleAuthorMap = new Map([...singleAuthor.keys()].map(id => [id, new Set(["scope"])]));
  const fallback = getCoordinatorEvidenceBank(
    singleAuthor,
    singleAuthorMap,
    [{ id: "scope", label: "Основная тема" }],
    4,
  );
  assert.equal(fallback.length, 4);
  assert.deepEqual(fallback.map(message => message.message_id), ["100", "101", "103", "104"]);
});

test("truncated batch excerpts remain unverified until a full single-message context is opened", async () => {
  const question = "Найди обсуждение ботов. Какие задачи им хотели поручить?";
  const longSource = "Полный исходный текст о создании и настройке помощника. ".repeat(12);
  let coordinatorInput = "";
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      coordinatorInput = options.messages[1].content;
      assert.match(coordinatorInput, /Полный исходный текст о создании и настройке помощника\./);
      assert.match(coordinatorInput, /Проверенных исходных сообщений|ID 101/);
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return { text: "Источник ID 101 проверен.", modelCalls: 1, modelRetries: 0 };
    }
    await options.executeTool("search_chat_messages", { queries: ["боты", "задачи"] }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: [101, 102] }, {});
    await options.executeTool("get_chat_message_context", {
      message_id: 101,
      before_count: 0,
      after_count: 0,
    }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Исследователь нашёл источники ID 101 и 102.", modelCalls: 1, modelRetries: 0 };
  };

  const result = await runMultiAgentResearch({
    question,
    chat: {},
    tools,
    executeTool: async name => {
      if (name === "search_chat_messages") {
        return {
          query_results: [
            { query: "боты", matched_count: 2, returned_message_ids: ["101"] },
            { query: "задачи", matched_count: 1, returned_message_ids: ["102"] },
          ],
          messages: [
            { message_id: "101", author: "@alice", text: "Фрагмент помощника", matched_queries: ["боты"] },
            { message_id: "102", author: "@bob", text: "Задача помощника", matched_queries: ["задачи"] },
          ],
        };
      }
      if (name === "get_chat_message_contexts") {
        return {
          messages: [
            {
              message_id: "101",
              author: "@alice",
              text: longSource.slice(0, 500),
              text_length: longSource.length,
              text_truncated: true,
            },
            {
              message_id: "102",
              author: "@bob",
              text: "Хотели поручить помощнику отдельную задачу.",
              text_length: 46,
              text_truncated: false,
            },
          ],
        };
      }
      if (name === "get_chat_message_context") {
        return {
          messages: [{
            message_id: "101",
            author: "@alice",
            text: longSource,
            text_length: longSource.length,
            text_truncated: false,
          }],
        };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 3_000,
  });

  assert.deepEqual(result.coverage.map(item => item.status), ["verified", "verified"]);
  assert.deepEqual(result.coverage.map(item => item.verifiedSourceIds), [["101"], ["102"]]);
  assert.equal(result.citationValidation.checkedSourceCount, 2);
  assert.ok(coordinatorInput.includes(longSource));
});

test("multi-agent search mapping follows tool normalization and preserves duplicate-query aspect links", async () => {
  const question = [
    "Проверь два пункта.",
    "1. Отдельная ветка Миба.",
    "2. Состояние Миба.",
  ].join("\n");
  const runAgentFn = async options => {
    if (options.stage.endsWith("coordinator")) {
      await options.modelRunner({}, { messages: [] }, { stage: options.stage });
      return {
        text: [
          "### requested_1: Отдельная ветка Миба",
          "### requested_2: Состояние Миба",
        ].join("\n"),
        modelCalls: 1,
        modelRetries: 0,
      };
    }

    await options.executeTool("search_chat_messages", {
      queries: [" тест ", "тест", "офлайн"],
      aspect_ids: ["requested_1", "requested_2", "requested_2"],
    }, {});
    await options.executeTool("get_chat_message_contexts", { message_ids: [101, 102] }, {});
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    return { text: "Независимый отчёт исследователя.", modelCalls: 1, modelRetries: 0 };
  };

  const result = await runMultiAgentResearch({
    question,
    chat: { title: "Arc2" },
    tools,
    executeTool: async (name, args) => {
      if (name === "search_chat_messages") {
        assert.deepEqual(args.queries, [" тест ", "тест", "офлайн"]);
        return {
          query_results: [
            { query: "тест", matched_count: 2, returned_message_ids: ["101", "102"] },
            { query: "офлайн", matched_count: 1, returned_message_ids: ["102"] },
          ],
          messages: [
            {
              message_id: "101",
              author: "@alice",
              text: "Предложили проверить отдельную ветку.",
              matched_queries: ["тест"],
            },
            {
              message_id: "102",
              author: "@bob",
              text: "Бот был офлайн.",
              matched_queries: ["тест", "офлайн"],
            },
          ],
        };
      }
      if (name === "get_chat_message_contexts") {
        return {
          messages: [
            { message_id: "101", author: "@alice", text: "Предложили проверить отдельную ветку.", text_truncated: false },
            { message_id: "102", author: "@bob", text: "Бот был офлайн.", text_truncated: false },
          ],
        };
      }
      return { messages: [] };
    },
    modelRunner: async () => usageResult(),
    runAgentFn,
    deadlineAt: Date.now() + 10_000,
  });

  assert.equal(result.sourceDiagnostics.invalidSearchMappings, 0);
  assert.equal(result.sourceDiagnostics.searchedPhraseCount, 6);
  assert.deepEqual(result.coverage[0].verifiedSourceIds, ["101", "102"]);
  assert.deepEqual(result.coverage[1].verifiedSourceIds, ["101", "102"]);
  assert.equal(result.coverage[0].distinctAuthorCount, 2);
  assert.equal(result.coverage[1].distinctAuthorCount, 2);
  assert.match(result.text, /Исходные сообщения проверены, но ни одно утверждение по этому аспекту не прошло независимую смысловую проверку/);
});

test("aspect coverage treats headings emptied by semantic redaction as missing content", () => {
  const aspects = [{ id: "scope", label: "Обсуждение", focus: "Проверка бота" }];
  const coverage = [{ id: "scope", status: "verified" }];
  const first = ensureAspectCoverage("### [scope] Обсуждение", aspects, coverage, { requireBody: true });

  assert.deepEqual(first.missingAspectIds, ["scope"]);
  assert.match(first.text, /Исходные сообщения проверены, но в разделе нет вывода/);

  const second = ensureAspectCoverage(first.text, aspects, coverage, { requireBody: true });
  assert.deepEqual(second.missingAspectIds, ["scope"]);
  assert.equal((second.text.match(/Исходные сообщения проверены, но в разделе нет вывода/g) || []).length, 1);

  const unchecked = ensureAspectCoverage(
    "### [scope] Обсуждение\\nЭтот аспект не удалось полноценно исследовать.",
    aspects,
    [{ id: "scope", status: "not_checked" }],
    { requireBody: true },
  );
  assert.deepEqual(unchecked.missingAspectIds, ["scope"]);
  assert.equal(unchecked.checkedAspectCount, 0);
});



test("multi-agent search aspect mapping reports raw query and aspect ID counts on rejection", async () => {
  const aspects = [
    { id: "scope", label: "Основная тема", focus: "Отдельная ветка тестирования" },
    { id: "outcomes", label: "Результаты", focus: "Состояние и качество работы" },
  ];

  const partial = normalizeSearchAspectMapping({
    queries: ["бот", "офлайн", "выдумывает"],
    aspect_ids: ["outcomes"],
  }, aspects);
  assert.equal(partial.valid, false);
  assert.equal(partial.reason, "aspect_id_count_mismatch");
  assert.equal(partial.requestedQueryCount, 3);
  assert.equal(partial.providedAspectIdCount, 1);

  const unknown = normalizeSearchAspectMapping({
    queries: ["бот", "офлайн"],
    aspect_ids: ["outcomes", "missing_aspect"],
  }, aspects);
  assert.equal(unknown.valid, false);
  assert.equal(unknown.reason, "unknown_or_missing_aspect_id");
  assert.equal(unknown.requestedQueryCount, 2);
  assert.equal(unknown.providedAspectIdCount, 2);

  const normalized = normalizeSearchAspectMapping({
    queries: [" тест ", "тест", "офлайн"],
    aspect_ids: ["scope", "outcomes", "outcomes"],
  }, aspects);
  assert.equal(normalized.valid, true);
  assert.deepEqual(normalized.queries, ["тест", "офлайн"]);
  assert.deepEqual([...normalized.aspectIdsByQuery.get("тест")], ["scope", "outcomes"]);
});

test("claim traceability accepts Markdown-decorated usernames and maps claims to their aspects", () => {
  const sources = new Map([
    ["101", { message_id: "101", author: "@alice", text: "Предложили создать отдельную ветку.", verified: true }],
    ["102", { message_id: "102", author: "@bob", text: "Бот выдумывает дичь.", verified: true }],
  ]);
  const aspectMap = new Map([
    ["101", new Set(["scope"])],
    ["102", new Set(["feedback"])],
  ]);
  const result = auditClaimTraceability([
    "Участник предложил создать отдельную ветку: ID 101, автор: `@alice`.",
    "Другой участник раскритиковал ответы бота: ID 102, автор: **@bob**.",
  ].join("\n"), sources, null, aspectMap);

  assert.equal(result.checkedClaimCount, 2);
  assert.equal(result.linkedClaimCount, 2);
  assert.equal(result.unlinkedClaimCount, 0);
  assert.deepEqual(result.claims.map(claim => claim.aspectIds), [["scope"], ["feedback"]]);
});

test("claim traceability keeps each sentence in its answer section instead of fanning out across source aspect tags", () => {
  const sources = new Map([
    ["101", {
      message_id: "101",
      author: "@alice",
      text: "Помощник Archero 2. Обращаться к нему можно словом Советник.",
      verified: true,
    }],
  ]);
  const aspects = [
    { id: "scope", label: "Появление помощника" },
    { id: "invocation", label: "Способ обращения" },
    { id: "commands", label: "Доступные команды" },
  ];
  const sourceAspectMap = new Map([
    ["101", new Set(["scope", "invocation", "commands"])],
  ]);
  const answer = [
    "### Появление помощника",
    "В чате появился помощник Archero 2: ID 101, автор: @alice.",
    "### Способ обращения",
    "К нему можно обратиться словом Советник: ID 101, автор: @alice.",
  ].join(String.fromCharCode(10));
  const audit = auditClaimTraceability(answer, sources, null, sourceAspectMap, aspects);

  assert.deepEqual(audit.claims.map(claim => claim.aspectIds), [["scope"], ["invocation"]]);
  const built = buildAspectAnswerFromClaims(aspects, [
    { id: "scope", status: "verified" },
    { id: "invocation", status: "verified" },
    { id: "commands", status: "verified" },
  ], audit.claims);
  assert.ok(built.includes("### [scope] Появление помощника"));
  assert.ok(built.includes("появился помощник Archero 2"));
  assert.ok(built.includes("### [invocation] Способ обращения"));
  assert.ok(built.includes("словом Советник"));
  const commandsSection = built.slice(built.indexOf("### [commands]"));
  assert.ok(!commandsSection.includes("появился помощник Archero 2"));
  assert.ok(!commandsSection.includes("словом Советник"));
});

test("deterministic aspect answer builder keeps only traceable claims and supports semantic allowlisting", () => {
  const aspects = [
    { id: "scope", label: "Основная тема" },
    { id: "feedback", label: "Обратная связь" },
  ];
  const coverage = [
    { id: "scope", status: "verified" },
    { id: "feedback", status: "verified" },
  ];
  const claims = [
    { claimId: "C1", text: "Участник предложил отдельную ветку: ID 101, автор: @alice.", aspectIds: ["scope"], traceable: true },
    { claimId: "C2", text: "Участник отметил, что бот выдумывает дичь: ID 102, автор: @bob.", aspectIds: ["feedback"], traceable: true },
    { claimId: "C3", text: "Неподтверждённая догадка о разработчике.", aspectIds: ["scope"], traceable: false },
  ];

  const complete = buildAspectAnswerFromClaims(aspects, coverage, claims);
  assert.match(complete, /### \[scope\] Основная тема/);
  assert.match(complete, /### \[feedback\] Обратная связь/);
  assert.match(complete, /предложил отдельную ветку/);
  assert.match(complete, /бот выдумывает дичь/);
  assert.doesNotMatch(complete, /Неподтверждённая догадка/);

  const supportedOnly = buildAspectAnswerFromClaims(aspects, coverage, claims, {
    supportedClaimIds: ["C2"],
  });
  assert.doesNotMatch(supportedOnly, /предложил отдельную ветку/);
  assert.match(supportedOnly, /бот выдумывает дичь/);
  assert.match(supportedOnly, /не прошло независимую смысловую проверку/);
});

test("aspect answer builder falls back to mapped, fully verified source excerpts when claims are untraceable", () => {
  const aspects = [
    { id: "scope", label: "Основная тема" },
    { id: "feedback", label: "Обратная связь" },
  ];
  const coverage = [
    { id: "scope", status: "verified" },
    { id: "feedback", status: "verified" },
  ];
  const evidenceBank = [
    { message_id: "101", author: "@alice", text: "Создай отдельную ветку для тестирования.", verified: true },
    { message_id: "102", author: "@bob", text: "Это сообщение не было полностью открыто.", verified: false },
    { message_id: "103", author: "@carol", text: "Бот иногда выдумывает ответы.", verified: true },
    { message_id: "104", author: "@dave", text: "Проверенное сообщение, не связанное с аспектами.", verified: true },
  ];
  const evidenceAspectMap = new Map([
    ["101", new Set(["scope"])],
    ["102", new Set(["scope"])],
    ["103", new Set(["feedback"])],
    ["104", new Set()],
  ]);

  const answer = buildAspectAnswerFromClaims(aspects, coverage, [], {
    evidenceBank,
    evidenceAspectMap,
    fallbackToSources: true,
    maxEvidencePerAspect: 2,
  });

  assert.match(answer, /Вывод агента не прошёл проверку привязки/u);
  assert.match(answer, /ID 101 · автор: @alice/u);
  assert.match(answer, /Создай отдельную ветку для тестирования/u);
  assert.match(answer, /ID 103 · автор: @carol/u);
  assert.match(answer, /Бот иногда выдумывает ответы/u);
  assert.doesNotMatch(answer, /ID 102/u);
  assert.doesNotMatch(answer, /ID 104/u);
  assert.doesNotMatch(answer, /Проверенное сообщение, не связанное с аспектами/u);
});

test("semantic review quota preserves mapped verified source excerpts without asserting they passed semantic review", () => {
  const aspects = [{ id: "identity", label: "Появление помощника" }];
  const coverage = [{ id: "identity", status: "verified" }];
  const evidenceBank = [{
    message_id: "44885",
    author: "@CABBA1",
    sender_type: "user",
    text: "— помощник по Archero 2",
    verified: true,
  }];
  const evidenceAspectMap = new Map([["44885", new Set(["identity"])]]);
  const result = buildAspectAnswerFromClaims(aspects, coverage, [], {
    supportedClaimIds: [],
    evidenceBank,
    evidenceAspectMap,
    fallbackToSources: true,
    sourceFallbackNote: "Независимая смысловая проверка остановилась из-за квоты провайдера; ниже приведены полностью открытые исходные сообщения без вывода о подтверждённости утверждений:",
  });

  assert.match(result, /квоты провайдера/u);
  assert.match(result, /ID 44885 · автор: @CABBA1/u);
  assert.match(result, /помощник по Archero 2/u);
  assert.doesNotMatch(result, /подтверждённый вывод/u);
});


test("short Archero helper prompt maps to three substantive aspects and ignores requirement bullets", () => {
  const question = [
    "1. Какой помощник для Archero 2 был представлен участникам, как с ним предлагалось взаимодействовать и какие команды были перечислены? Учитывай также последующее предложение изменить отображаемое имя.",
    "Требования:",
    "— Для каждого существенного фактического утверждения укажи ID исходного сообщения и его автора.",
    "— Отделяй прямые сведения участников от предположений и собственных выводов.",
    "— Сохраняй хронологию, уточнения и противоречия.",
    "— Не объединяй разных ботов, проекты и участников без доказательств.",
    "— Не считай отсутствие результатов поиска доказательством отсутствия обсуждения.",
    "— Если контекст сообщения недоступен, прямо обозначь ограничение.",
    "— В конце каждого пункта укажи, насколько полно он подтверждён источниками.",
  ].join("\n");
  const aspects = buildResearchAspects(question);
  assert.deepEqual(aspects.map(item => item.id), [
    "bot_presentation", "interaction_commands", "display_name",
  ]);
  assert.ok(aspects.find(item => item.id === "interaction_commands").searchTerms.includes("/summary"));
  assert.ok(aspects.find(item => item.id === "interaction_commands").searchTerms.includes("/stats"));
  assert.ok(aspects.find(item => item.id === "interaction_commands").searchTerms.includes("/me"));
  assert.ok(aspects.find(item => item.id === "display_name").searchTerms.includes("Archero_support"));
  assert.ok(aspects.every(item => item.acceptanceCriteria.length > 0));
  const generic = buildResearchAspects("Найди обсуждение игрового помощника и его задач.");
  assert.equal(generic.some(item => item.id === "bot_presentation"), false);
});

test("provider quota exhaustion is distinct from transient Gemini 503 overload", () => {
  assert.equal(isProviderQuotaExhaustedError(Object.assign(
    new Error("You exceeded your current quota, please check your plan and billing details."),
    { status: 429 }
  )), true);
  assert.equal(isProviderQuotaExhaustedError(Object.assign(
    new Error("This model is currently experiencing high demand."),
    { status: 503 }
  )), false);
  assert.equal(isProviderQuotaExhaustedError(Object.assign(
    new Error("RESOURCE_EXHAUSTED"),
    { status: 503 }
  )), true);
});

test("deterministic coordinator fallback synthesizes only claims supported by mapped relevant source messages", () => {
  const aspects = buildResearchAspects(
    "Какой помощник для Archero 2 был представлен, как с ним взаимодействовать и какие команды есть? Учитывай также предложение изменить отображаемое имя.\\nТребования: авторы и ID."
  );
  const evidenceBank = [
    { message_id: "44885", author: "@CABBA1", sender_type: "user", text: "— помощник по Archero 2. Спросить: «Советник, ... » или через @archero_helper_bot или ответом на сообщение. Команды: /summary, /stats, /me.", verified: true },
    { message_id: "47554", author: "@CABBA1", sender_type: "user", text: "И вам если че не нужно вечно тегать сообщение бота, чтоб что-то спросить. Можно просто обратиться к нему на «Советник».", verified: true },
    { message_id: "47556", author: "@DivineWukong", sender_type: "user", text: "Впринципе его можно так и подписать. А то Archero_support, имя Советник не очевидно.", verified: true },
    { message_id: "46387", author: "Sagittarius A*", sender_type: "user", text: "Не качай больше банки.", verified: true },
  ];
  const evidenceAspectMap = new Map([
    ["44885", new Set(["bot_presentation", "interaction_commands"])],
    ["47554", new Set(["interaction_commands"])],
    ["47556", new Set(["display_name"])],
    ["46387", new Set(["bot_presentation"])],
  ]);
  const result = buildDeterministicCoordinatorFallback({
    aspects,
    coverage: aspects.map(item => ({ id: item.id, status: "verified" })),
    researcherResults: [{
      profile: { id: "auditor" },
      report: [
        "Участник @CABBA1 представил помощника по Archero 2 и указал адрес @archero_helper_bot (ID 44885, автор: @CABBA1).",
        "В анонсе перечислены команды /summary, /stats и /me (ID 44885, автор: @CABBA1).",
        "Позднее @CABBA1 уточнил, что можно обратиться к помощнику как к «Советнику», не тегая сообщение (ID 47554, автор: @CABBA1).",
        "@DivineWukong предложил имя Archero_support, поскольку название «Советник» неочевидно (ID 47556, автор: @DivineWukong).",
      ].join("\n"),
    }],
    evidenceBank,
    evidenceAspectMap,
  });
  assert.ok(result.claimCount >= 4);
  assert.match(result.text, /\/summary, \/stats и \/me/u);
  assert.match(result.text, /ID 47556, автор: @DivineWukong/u);
  assert.doesNotMatch(result.text, /46387|Не качай больше банки/u);
  assert.equal(result.sourceOnlySectionCount, 0);
});

test("search tool schema constrains aspect IDs to the current question's exact aspect map", () => {
  const aspects = [
    { id: "scope", label: "Основная тема" },
    { id: "people", label: "Разработчики" },
    { id: "feedback", label: "Обратная связь" },
  ];
  const tool = {
    name: "search_chat_messages",
    parameters: {
      type: "object",
      properties: {
        queries: { type: "array", items: { type: "string" } },
        aspect_ids: { type: "array", items: { type: "string" } },
      },
      required: ["queries"],
    },
  };
  const constrained = constrainSearchToolAspectIds(tool, aspects);
  assert.deepEqual(
    constrained.parameters.properties.aspect_ids.items.enum,
    ["scope", "people", "feedback"],
  );
  assert.ok(constrained.parameters.required.includes("aspect_ids"));
  assert.equal(tool.parameters.required.includes("aspect_ids"), false);
});

