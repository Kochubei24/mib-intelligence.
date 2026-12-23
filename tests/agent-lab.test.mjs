import test from "node:test";
import assert from "node:assert/strict";
import { acquireAgentLabExecutionLock, acquireAgentLabExecutionLease, isNeonPooledConnectionString, AGENT_LAB_EXECUTION_LEASE_MS, AGENT_LAB_REQUEST_BUDGET_MS, PRODUCTION_SINGLE_AGENT_REQUEST_DEADLINE_MS, PRODUCTION_SINGLE_AGENT_CONFIG, getAgentLabToolExecutionHeadroomMs, extractAgentLabBearerToken, agentLabTokenMatches, isAgentLabEnvironmentEnabled, normalizeAgentLabRequest, getDefaultAgentLabSettings, normalizeAgentLabSettings, MAX_BODY_BYTES, MAX_QUESTION_CHARS } from "../src/agent-lab.js";
import { buildResearchAspects } from "../src/agent-lab-multi.js";
import { runSingleAgentGapClosure, captureSingleAgentToolEvidence, buildSingleAgentCoverage } from "../server/agent-lab.js";
import { detectProductionHistoryPeriod, buildProductionSingleAgentMessages } from "../server/agent-lab.js";
import { buildResearchBenchmarkExport } from "../src/research-benchmark-export.js";

test("Agent Lab serializes independent requests with a PostgreSQL advisory lock", async () => {
  const calls = [];
  const makeClient = acquired => ({
    released: 0,
    async query(sql, params) {
      calls.push({ sql, params, acquired });
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired }] };
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ released: true }] };
      throw new Error("Unexpected lock query");
    },
    release(error) {
      this.released += 1;
      this.releaseError = error || null;
    },
  });
  const owner = makeClient(true);
  const contender = makeClient(false);
  const nextOwner = makeClient(true);
  const clients = [owner, contender, nextOwner];
  const db = { pool: { connect: async () => clients.shift() } };

  const releaseOwner = await acquireAgentLabExecutionLock(db);
  assert.equal(typeof releaseOwner, "function");
  assert.equal(await acquireAgentLabExecutionLock(db), null);
  assert.equal(contender.released, 1, "a busy request must return its pool connection immediately");

  await releaseOwner();
  await releaseOwner();
  assert.equal(owner.released, 1);
  assert.equal(calls.filter(call => call.sql.includes("pg_advisory_unlock")).length, 1);

  const releaseNextOwner = await acquireAgentLabExecutionLock(db);
  assert.equal(typeof releaseNextOwner, "function");
  await releaseNextOwner();
  assert.equal(nextOwner.released, 1);
});

test("Neon pooled URLs use an owner-token lease instead of a session advisory lock", async () => {
  const calls = [];
  const db = {
    pool: {
      async query(sql, params) {
        calls.push({ sql, params });
        if (sql.includes("INSERT INTO agent_lab_execution_leases")) {
          return { rowCount: 1, rows: [{ owner_token: params[1] }] };
        }
        if (sql.includes("DELETE FROM agent_lab_execution_leases")) {
          return { rowCount: 1, rows: [{ lock_key: params[0] }] };
        }
        throw new Error("Unexpected lease query");
      },
    },
  };
  const databaseUrl = "postgresql://user:password@ep-cool-rain-pooler.eu-west-1.aws.neon.tech/neondb";
  assert.equal(isNeonPooledConnectionString(databaseUrl), true);
  assert.equal(isNeonPooledConnectionString("postgresql://user:password@ep-cool-rain.eu-west-1.aws.neon.tech/neondb"), false);

  const release = await acquireAgentLabExecutionLock(db, { databaseUrl });
  assert.equal(typeof release, "function");
  await release();
  await release();

  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /INSERT INTO agent_lab_execution_leases/u);
  assert.match(calls[0].sql, /ON CONFLICT \(lock_key\) DO UPDATE/u);
  assert.match(calls[0].sql, /expires_at <= NOW\(\)/u);
  assert.match(calls[1].sql, /DELETE FROM agent_lab_execution_leases/u);
  assert.equal(calls[0].params[0], "global");
  assert.equal(calls[0].params[2], AGENT_LAB_EXECUTION_LEASE_MS);
  assert.doesNotMatch(calls.map(call => call.sql).join("\n"), /pg_try_advisory_lock|pg_advisory_unlock/u);
});

test("Agent Lab execution lease outlives its hard request limit", () => {
  assert.equal(AGENT_LAB_EXECUTION_LEASE_MS, 210_000);
  assert.ok(AGENT_LAB_EXECUTION_LEASE_MS > 180_000);
  assert.ok(AGENT_LAB_EXECUTION_LEASE_MS > AGENT_LAB_REQUEST_BUDGET_MS);
});

test("Agent Lab destroys the checked-out client when lock acquisition fails", async () => {
  const acquisitionError = new Error("advisory lock query failed");
  const releaseCalls = [];
  const client = {
    async query() { throw acquisitionError; },
    release(...args) { releaseCalls.push(args); },
  };

  await assert.rejects(
    acquireAgentLabExecutionLock({ pool: { connect: async () => client } }),
    error => error === acquisitionError,
  );
  assert.deepEqual(releaseCalls, [[true]]);
});

test("Agent Lab destroys its lock-owning connection when advisory unlock fails", async () => {
  const releaseCalls = [];
  const client = {
    async query(sql) {
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
      if (sql.includes("pg_advisory_unlock")) throw new Error("database connection lost");
      throw new Error("Unexpected lock query");
    },
    release(...args) { releaseCalls.push(args); },
  };
  const releaseLock = await acquireAgentLabExecutionLock({
    pool: { connect: async () => client },
  });

  await assert.rejects(releaseLock, /database connection lost/u);
  assert.deepEqual(releaseCalls, [[true]]);
});

test("Agent Lab SQL headroom follows the configured statement timeout and stays within its request budget", () => {
  assert.equal(getAgentLabToolExecutionHeadroomMs({}), 20_000);
  assert.equal(getAgentLabToolExecutionHeadroomMs({ DB_STATEMENT_TIMEOUT_MS: "30000" }), 35_000);
  assert.equal(getAgentLabToolExecutionHeadroomMs({ DB_STATEMENT_TIMEOUT_MS: "invalid" }), 20_000);
  assert.equal(getAgentLabToolExecutionHeadroomMs({ DB_STATEMENT_TIMEOUT_MS: "-1" }), 20_000);
  assert.equal(getAgentLabToolExecutionHeadroomMs({ DB_STATEMENT_TIMEOUT_MS: "90000" }), 95_000);
});

test("Agent Lab request deadline leaves response and lock-release headroom inside the 180-second Vercel route", () => {
  assert.equal(AGENT_LAB_REQUEST_BUDGET_MS, 150_000);
  assert.ok(AGENT_LAB_REQUEST_BUDGET_MS < 180_000);
});

test("Agent Lab compares access tokens without accepting empty values", () => {
  assert.equal(agentLabTokenMatches("secret-token", "secret-token"), true);
  assert.equal(agentLabTokenMatches("secret-token", "secret-token-2"), false);
  assert.equal(agentLabTokenMatches("", "secret-token"), false);
  assert.equal(agentLabTokenMatches("secret-token", ""), false);
  assert.equal(agentLabTokenMatches(null, "secret-token"), false);
});

test("Agent Lab is enabled only on its exact protected Preview branch", () => {
  const allowedEnvironment = {
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_REF: "feat/agent-core-preview-lab",
    AGENT_LAB_ENABLED: "1",
  };

  assert.equal(isAgentLabEnvironmentEnabled(allowedEnvironment), true);
  assert.equal(isAgentLabEnvironmentEnabled({
    ...allowedEnvironment,
    VERCEL_GIT_COMMIT_REF: "feat/another-branch",
  }), false);
  assert.equal(isAgentLabEnvironmentEnabled({
    ...allowedEnvironment,
    VERCEL_ENV: "production",
  }), false);
  assert.equal(isAgentLabEnvironmentEnabled({
    ...allowedEnvironment,
    VERCEL_ENV: "development",
  }), false);
  assert.equal(isAgentLabEnvironmentEnabled({
    ...allowedEnvironment,
    AGENT_LAB_ENABLED: "0",
  }), false);
  assert.equal(isAgentLabEnvironmentEnabled({
    VERCEL_ENV: "preview",
    AGENT_LAB_ENABLED: "1",
  }), false, "missing branch metadata must fail closed");
  assert.equal(isAgentLabEnvironmentEnabled(null), false);
});

test("Agent Lab extracts bearer tokens from HTTP authorization headers", () => {
  assert.equal(extractAgentLabBearerToken("Bearer secret-token"), "secret-token");
  assert.equal(extractAgentLabBearerToken("bearer secret-token"), "secret-token");
  assert.equal(extractAgentLabBearerToken("  Bearer   secret-token  "), "secret-token");
  assert.equal(extractAgentLabBearerToken("secret-token"), "");
  assert.equal(extractAgentLabBearerToken("Bearersecret-token"), "");
  assert.equal(extractAgentLabBearerToken("Basic secret-token"), "");
  assert.equal(extractAgentLabBearerToken("Bearer "), "");
  assert.equal(extractAgentLabBearerToken(null), "");
});

test("Production single-agent control uses the live history-agent limits", () => {
  assert.deepEqual(PRODUCTION_SINGLE_AGENT_CONFIG, {
    maxModelCalls: 4,
    maxToolCalls: 3,
    maxTokens: 800,
    reasoningEffort: "medium",
    requireToolCallOnFirstStep: true,
    maxModelRequestTimeoutMs: 20_000,
    maxModelRetries: 0,
  });
  assert.equal(PRODUCTION_SINGLE_AGENT_REQUEST_DEADLINE_MS, 30_000);
});

test("Agent Lab mode profiles expose editable model, runtime, role, prompt and tool settings", () => {
  const production = getDefaultAgentLabSettings("production_single");
  assert.equal(production.agent.maxModelCalls, 4);
  assert.equal(production.agent.maxToolCalls, 3);
  assert.equal(production.agent.maxTokens, 800);
  assert.equal(production.agent.reasoningEffort, "medium");
  assert.deepEqual(production.model.retryDelaysMs, [2_000, 5_000, 10_000]);
  assert.equal(production.runtime.requestDeadlineMs, 30_000);
  assert.equal(production.history.defaultPeriodHours, 6);
  assert.ok(production.tools.enabled.includes("search_chat_messages"));
  assert.ok(production.tools.enabled.includes("count_chat_participants"));
  assert.ok(production.tools.enabled.includes("get_chat_participant_profile"));
  assert.equal(production.tools.searchMaxQueries, 8);
  assert.equal(production.tools.searchQueryMaxCharacters, 100);
  assert.equal(production.tools.searchResultLimit, 35);
  assert.equal(production.tools.batchContextMaxMessages, 15);
  assert.equal(production.tools.selectedTopicSourceMaxMessages, 80);
  assert.equal(production.tools.participantProfileCandidateLimit, 6);
  assert.equal(typeof production.prompts.backupResearcherInstructionsOverride, "string");
  assert.equal(typeof production.prompts.backupResearcherAppend, "string");
  assert.equal(typeof production.prompts.historySystemOverride, "string");

  const multi = getDefaultAgentLabSettings("multi_judge");
  assert.deepEqual(multi.research.researcherIds, ["archivist", "auditor"]);
  assert.equal(multi.roles.archivist.maxModelCalls, 8);
  assert.equal(multi.roles.auditor.maxModelCalls, 8);
  assert.equal(multi.roles.coordinator.maxModelCalls, 2);
  assert.equal(multi.roles.judge.enabled, true);
  assert.equal(multi.roles.judge.threshold, 99);
  assert.equal(multi.roles.judge.maxQueriesPerRound, 6);
  assert.equal(multi.roles.judge.maxQueriesPerAspect, 2);
  assert.equal(multi.roles.judge.maxToolCalls, 0);
  assert.equal(multi.research.semanticAuditEnabled, true);
  assert.equal(multi.research.plannerMaxAspects, 8);
  assert.equal(multi.research.recoveryMaxQueries, 8);
  assert.equal(multi.research.recoveryMaxReportCharacters, 2_200);
  assert.equal(multi.research.coordinatorEvidenceMaxSources, 40);
});

test("Agent Lab settings are validated, clamped and restricted to supported tools", () => {
  const normalized = normalizeAgentLabSettings({
    model: {
      name: "gemini-4-preview",
      reasoningEffort: "high",
      requestTimeoutMs: 999_999,
      retryDelaysMs: [0, 700, 999_999, 10_000],
    },
    agent: {
      maxModelCalls: 99,
      maxToolCalls: -2,
      maxTokens: 99_999,
      reasoningEffort: "minimal",
    },
    runtime: { requestDeadlineMs: 999_999 },
    research: {
      researcherIds: ["archivist", "archivist", "unknown"],
      maxProviderRequests: 999,
      plannerMaxAspects: 99,
      recoveryMaxQueries: 99,
      recoveryMaxReportCharacters: 99_999,
      coordinatorEvidenceMaxSources: 999,
      semanticAuditMaxBatches: 99,
    },
    roles: { judge: { maxQueriesPerRound: 99, maxQueriesPerAspect: 99, maxQueryLength: 999, maxToolCalls: 7 } },
    tools: { enabled: ["search_chat_messages", "get_chat_pair_interactions", "unknown"] },
    prompts: { historySystemOverride: "x".repeat(20_000) },
    output: { maxAnswerCharacters: 99_999 },
  }, "multi_history");

  assert.equal(normalized.model.name, "gemini-4-preview");
  assert.equal(normalized.model.requestTimeoutMs, 55_000);
  assert.deepEqual(normalized.model.retryDelaysMs, [250, 700, 30_000]);
  assert.equal(normalized.agent.maxModelCalls, 18);
  assert.equal(normalized.agent.maxToolCalls, 0);
  assert.equal(normalized.agent.maxTokens, 8_192);
  assert.equal(normalized.runtime.requestDeadlineMs, AGENT_LAB_REQUEST_BUDGET_MS);
  assert.deepEqual(normalized.research.researcherIds, ["archivist"]);
  assert.equal(normalized.research.maxProviderRequests, 54);
  assert.equal(normalized.research.plannerMaxAspects, 8);
  assert.equal(normalized.research.recoveryMaxQueries, 8);
  assert.equal(normalized.research.recoveryMaxReportCharacters, 5_000);
  assert.equal(normalized.research.coordinatorEvidenceMaxSources, 80);
  assert.equal(normalized.research.semanticAuditMaxBatches, 5);
  assert.equal(normalized.roles.judge.maxQueriesPerRound, 8);
  assert.equal(normalized.roles.judge.maxQueriesPerAspect, 4);
  assert.equal(normalized.roles.judge.maxQueryLength, 200);
  assert.equal(normalized.roles.judge.maxToolCalls, 0);
  assert.deepEqual(normalized.tools.enabled, ["search_chat_messages"]);
  assert.equal(normalized.tools.searchMaxQueries, 8);
  assert.equal(normalized.tools.searchQueryMaxCharacters, 100);
  assert.equal(normalized.tools.selectedTopicSourceMaxMessages, 80);
  assert.equal(normalized.tools.participantProfileCandidateLimit, 20);
  assert.equal(normalized.tools.searchPerSideLimit, 5);
  assert.equal(normalized.tools.searchResultLimit, 80);
  assert.equal(normalized.tools.batchContextMaxMessages, 50);
  assert.equal(normalized.tools.singleContextMaxCharacters, 4_096);
  assert.equal(normalized.prompts.historySystemOverride.length, 12_000);
  assert.equal(normalized.output.maxAnswerCharacters, 20_000);

  assert.throws(
    () => normalizeAgentLabSettings({ model: { name: "openai/gpt-oss-120b" } }, "history"),
    /Gemini model ID/u,
  );
  assert.throws(
    () => normalizeAgentLabSettings({ research: { researcherIds: [] } }, "multi_history"),
    /хотя бы одного исследователя/u,
  );
});

test("Agent Lab accepts a settings profile in the request and preserves topic scope", () => {
  const settings = getDefaultAgentLabSettings("topic");
  const request = normalizeAgentLabRequest({
    mode: "topic",
    question: "Продолжи анализ темы",
    topicNumber: 2,
    settings,
  });
  assert.equal(request.mode, "topic");
  assert.equal(request.topicNumber, 2);
  assert.equal(request.settings.agent.maxModelCalls, 18);
  assert.equal(request.settings.tools.enabled.includes("get_selected_topic_sources"), true);
});

test("Production single-agent control mirrors the live history period and prompt scope", () => {
  const fallback = detectProductionHistoryPeriod("Кто это предложил?");
  assert.equal(fallback.label, "за последние 6 часов");
  assert.equal(Date.parse(fallback.to) - Date.parse(fallback.from), 6 * 60 * 60 * 1000);
  assert.equal(detectProductionHistoryPeriod("Что было за сутки?").label, "за последние 24h");
  assert.equal(detectProductionHistoryPeriod("Обсуждение за неделю").label, "за последние 7d");
  assert.equal(detectProductionHistoryPeriod("Что происходило за месяц?").label, "за последние 30d");

  const messages = buildProductionSingleAgentMessages({
    question: "Кто начал обсуждение?",
    period: { label: "за последние 6 часов" },
    topicMemory: "Дополнительная тематическая память.",
    transcript: "[10:00 UTC] @alice: Начала обсуждение.",
  });
  assert.equal(messages.length, 3);
  assert.match(messages[0].content, /Публичный поиск в интернете в MIB v1 отключён/u);
  assert.match(messages[1].content, /исследовательским агентом истории сообщества/u);
  assert.match(messages[2].content, /Период анализа: за последние 6 часов/u);
  assert.match(messages[2].content, /Дополнительная тематическая память/u);
  assert.match(messages[2].content, /Последние сообщения группы/u);
});

test("Benchmark export accepts the Production single-agent control label", () => {
  const result = buildResearchBenchmarkExport({
    mode: "production_single",
    question: "Кто начал обсуждение?",
    answer: "Ответ.",
  });
  assert.equal(result.mode, "production_single");
  assert.equal(result.verifiedSources.length, 0);
});

test("Agent Lab accepts the supported research modes", () => {
  assert.deepEqual(
    normalizeAgentLabRequest({ mode: "history", question: "Кто начал обсуждение?" }),
    { mode: "history", question: "Кто начал обсуждение?" }
  );
  assert.deepEqual(
    normalizeAgentLabRequest({ mode: "multi_history", question: "Исследуй историю двумя агентами" }),
    { mode: "multi_history", question: "Исследуй историю двумя агентами" }
  );
  assert.deepEqual(
    normalizeAgentLabRequest({ mode: "production_single", question: "Кто начал обсуждение?" }),
    { mode: "production_single", question: "Кто начал обсуждение?" }
  );
  assert.deepEqual(
    normalizeAgentLabRequest({ mode: "conversation", question: "Привет" }),
    { mode: "conversation", question: "Привет" }
  );
  assert.deepEqual(
    normalizeAgentLabRequest({ mode: "topic", topicNumber: 3, question: "Кто приводил аргументы?" }),
    { mode: "topic", topicNumber: 3, question: "Кто приводил аргументы?" }
  );
  assert.deepEqual(normalizeAgentLabRequest({ mode: "topics" }), { mode: "topics" });
});

test("Agent Lab benchmark evidence export is explicit and restricted to history research modes", () => {
  assert.deepEqual(
    normalizeAgentLabRequest({
      mode: "history",
      question: "Какие источники подтверждают ответ?",
      includeBenchmarkEvidence: true,
    }),
    {
      mode: "history",
      question: "Какие источники подтверждают ответ?",
      includeBenchmarkEvidence: true,
    },
  );
  assert.deepEqual(
    normalizeAgentLabRequest({
      mode: "multi_history",
      question: "Исследуй историю",
      includeBenchmarkEvidence: true,
    }),
    {
      mode: "multi_history",
      question: "Исследуй историю",
      includeBenchmarkEvidence: true,
    },
  );
  assert.deepEqual(
    normalizeAgentLabRequest({
      mode: "production_single",
      question: "Кто начал обсуждение?",
      includeBenchmarkEvidence: true,
    }),
    {
      mode: "production_single",
      question: "Кто начал обсуждение?",
      includeBenchmarkEvidence: true,
    },
  );
  assert.deepEqual(
    normalizeAgentLabRequest({
      mode: "history",
      question: "Обычный запрос",
      includeBenchmarkEvidence: false,
    }),
    { mode: "history", question: "Обычный запрос" },
  );
  assert.throws(() => normalizeAgentLabRequest({
    mode: "topic",
    topicNumber: 1,
    question: "Продолжи тему",
    includeBenchmarkEvidence: true,
  }), /только в режимах исследования истории/u);
  assert.throws(() => normalizeAgentLabRequest({
    mode: "conversation",
    question: "Привет",
    includeBenchmarkEvidence: true,
  }), /только в режимах исследования истории/u);
});

test("Agent Lab rejects invalid modes, empty and oversized questions, and invalid topic numbers", () => {
  assert.throws(() => normalizeAgentLabRequest({ mode: "admin", question: "hi" }), /Неизвестный режим/);
  assert.throws(() => normalizeAgentLabRequest({ mode: "history", question: "   " }), /Напиши вопрос/);
  assert.equal(normalizeAgentLabRequest({ mode: "history", question: "x".repeat(MAX_QUESTION_CHARS) }).question.length, MAX_QUESTION_CHARS);
  assert.throws(() => normalizeAgentLabRequest({ mode: "history", question: "x".repeat(MAX_QUESTION_CHARS + 1) }), /слишком длинный/);
  assert.equal(MAX_BODY_BYTES, 64_000);
  assert.throws(() => normalizeAgentLabRequest({ mode: "history", question: "короткий вопрос", extra: "x".repeat(MAX_BODY_BYTES) }), /Запрос слишком большой/);
  assert.throws(() => normalizeAgentLabRequest({ mode: "topic", topicNumber: 0, question: "test" }), /номер темы/);
  assert.throws(() => normalizeAgentLabRequest({ mode: "topic", topicNumber: "abc", question: "test" }), /номер темы/);
  assert.throws(() => normalizeAgentLabRequest("not-json"), /корректный JSON/);
});


test("single-agent gap closure reserves enough time for its longest SQL statement", async () => {
  const aspects = buildResearchAspects("Найди обсуждение игрового помощника и его задач.");
  const metrics = {
    toolsUsed: [],
    searchCalls: 0,
    invalidSearchMappings: 0,
    coverageSearches: aspects.map(aspect => ({
      aspectId: aspect.id,
      query: aspect.focus.slice(0, 45),
      matchedCount: 0,
      returnedMessageIds: [],
    })),
    evidenceById: new Map(),
    evidenceAspectMap: new Map(),
  };
  let toolCalls = 0;
  const result = await runSingleAgentGapClosure({
    metrics,
    aspects,
    deadlineAt: Date.now() + 5_000,
    minToolExecutionBudgetMs: 10_000,
    executeTool: async () => { toolCalls += 1; return {}; },
  });
  assert.ok(result.aspects.length > 0, "the fixture should contain follow-up aspects");
  assert.equal(result.attempted, false);
  assert.equal(toolCalls, 0);
});

test("single-agent gap closure does not start after the client cancels the request", async () => {
  const controller = new AbortController();
  controller.abort();
  let toolCalls = 0;
  await assert.rejects(
    runSingleAgentGapClosure({
      metrics: {},
      aspects: [],
      executeTool: async () => { toolCalls += 1; return {}; },
      deadlineAt: Date.now() + 5_000,
      signal: controller.signal,
    }),
    error => error.code === "AGENT_REQUEST_ABORTED",
  );
  assert.equal(toolCalls, 0);
});

test("single-agent gap closure adaptively searches for criterion gaps missed by source-count checks", async () => {
  const aspects = [{
    id: "scope",
    label: "Причина отказа",
    focus: "Почему участники перестали пользоваться решением?",
    searchTerms: ["перестали пользоваться"],
    acceptanceCriteria: ["Найти прямое объяснение причины прекращения использования."],
  }];
  const metrics = {
    toolsUsed: [],
    searchCalls: 0,
    providerRequests: 0,
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, available: false },
    coverageSearches: [{
      aspectId: "scope",
      query: "перестали пользоваться",
      matchedCount: 4,
      returnedMessageIds: ["101", "102", "103", "104"],
    }],
    evidenceById: new Map([
      ["101", { message_id: "101", author: "@alice", date: "2026-12-01", text: "Мы перестали этим пользоваться.", verified: true, text_truncated: false }],
      ["102", { message_id: "102", author: "@bob", date: "2026-12-02", text: "Я тоже перестал пользоваться этим решением.", verified: true, text_truncated: false }],
      ["103", { message_id: "103", author: "@carol", date: "2026-12-03", text: "Мы больше не используем этот инструмент.", verified: true, text_truncated: false }],
      ["104", { message_id: "104", author: "@dave", date: "2026-12-04", text: "Сейчас уже не пользуемся.", verified: true, text_truncated: false }],
    ]),
    evidenceAspectMap: new Map([
      ["101", new Set(["scope"])],
      ["102", new Set(["scope"])],
      ["103", new Set(["scope"])],
      ["104", new Set(["scope"])],
    ]),
  };
  assert.equal(buildSingleAgentCoverage(metrics, aspects)[0].requiresFollowUp, false,
    "initial source count and sample size are sufficient even though the reason criterion is unanswered");
  let adaptiveCalls = 0;
  let searchArgs = null;
  const modelRunner = async (_env, input, options) => {
    assert.equal(options.stage, "agent-lab-history-adaptive-gap-planner");
    adaptiveCalls += 1;
    metrics.providerRequests += 1;
    return {
      choices: [{
        message: {
          content: JSON.stringify({
            queries: [{
              aspect_id: "scope",
              query: "что вызвало прекращение использования",
              rationale: "Первый источник подтверждает прекращение использования, но не указывает причину.",
            }],
          }),
        },
      }],
      usage: { prompt_tokens: 450, completion_tokens: 70, total_tokens: 520 },
    };
  };
  const result = await runSingleAgentGapClosure({
    metrics,
    aspects,
    executeTool: async (name, args) => {
      if (name === "search_chat_messages") {
        searchArgs = args;
        return {
          query_results: args.queries.map(query => ({
            query,
            matched_count: query === "что вызвало прекращение использования" ? 1 : 0,
            returned_message_ids: query === "что вызвало прекращение использования" ? ["105"] : [],
          })),
          messages: [{
            message_id: "105",
            author: "@bob",
            text: "Мы отказались, потому что на это уходило слишком много времени.",
            matched_queries: ["что вызвало прекращение использования"],
          }],
        };
      }
      if (name === "get_chat_message_contexts") {
        return {
          messages: args.message_ids.map(id => ({
            message_id: String(id),
            author: "@bob",
            date: "2026-12-05",
            text: "Мы отказались, потому что на это уходило слишком много времени.",
            text_truncated: false,
          })),
        };
      }
      return { messages: [] };
    },
    deadlineAt: Date.now() + 15_000,
    enableAdaptiveRecovery: true,
    env: {},
    question: "Почему участники перестали пользоваться решением?",
    researchPlan: {
      responseLanguage: "ru",
      goal: "Найти причину отказа.",
      aspects,
    },
    report: "Источник подтверждает прекращение использования, но причина в найденных репликах не установлена.",
    modelRunner,
  });

  assert.equal(adaptiveCalls, 1);
  assert.ok(searchArgs.queries.includes("что вызвало прекращение использования"));
  assert.deepEqual(searchArgs.aspect_ids, searchArgs.queries.map(() => "scope"));
  assert.equal(result.adaptivePlanner.status, "planned");
  assert.equal(result.adaptivePlanner.queryCount, 1);
  assert.equal(result.searchCalls, 1);
  assert.equal(result.contextCalls, 1);
  assert.ok(result.openedSourceIds.includes("105"));
  assert.ok(metrics.evidenceById.get("105").verified);
  assert.equal(buildSingleAgentCoverage(metrics, aspects)[0].requiresFollowUp, false,
    "source counts were already sufficient before adaptive planning");
  assert.equal(metrics.recoveryPlannerModelCalls, 1);
});

test("single-agent gap closure searches checklist aliases and fairly opens more sources", async () => {
  const question = [
    "Восстанови инициативы.",
    "1. Программа для расчёта шанса выпадения в Archero.",
    "2. Шуточный дубль или клон Archero.",
    "3. Расходы на Gemini/API и варианты оплаты.",
  ].join("\n");
  const aspects = buildResearchAspects(question);
  const metrics = {
    toolsUsed: [],
    searchCalls: 0,
    invalidSearchMappings: 0,
    coverageSearches: aspects.map((aspect, index) => ({
      aspectId: aspect.id,
      query: aspect.focus.slice(0, 45),
      matchedCount: index === 0 ? 4 : 1,
      returnedMessageIds: [String(100 + index)],
    })),
    evidenceById: new Map([["100", {
      message_id: "100",
      author: "@alice",
      text: "Полное сообщение о программе шансов.",
      verified: true,
    }]]),
    evidenceAspectMap: new Map([
      ["100", new Set(["requested_1"])],
      ["101", new Set(["requested_2"])],
      ["102", new Set(["requested_3"])],
    ]),
  };
  let openedIds = [];
  let searchArgs = null;

  const result = await runSingleAgentGapClosure({
    metrics,
    aspects,
    deadlineAt: Date.now() + 10_000,
    executeTool: async (name, args) => {
      if (name === "search_chat_messages") {
        searchArgs = args;
        const phraseIndexByAspect = new Map();
        const idsByAspect = {
          requested_1: [["110", "111"], ["112", "113"]],
          requested_2: [["210", "211"], ["212", "213"]],
          requested_3: [["310", "311"], ["312", "313"]],
        };
        const queryResults = args.queries.map((query, index) => {
          const aspectId = args.aspect_ids[index];
          const phraseIndex = phraseIndexByAspect.get(aspectId) || 0;
          phraseIndexByAspect.set(aspectId, phraseIndex + 1);
          const ids = idsByAspect[aspectId][phraseIndex];
          return { query, matched_count: ids.length, returned_message_ids: ids };
        });
        const aspectIndex = { requested_1: 0, requested_2: 1, requested_3: 2 };
        return {
          query_results: queryResults,
          messages: queryResults.flatMap((item, index) => item.returned_message_ids.map(id => ({
            message_id: id,
            author: "@author" + aspectIndex[args.aspect_ids[index]],
            text: "Фрагмент по пункту " + (aspectIndex[args.aspect_ids[index]] + 1),
            matched_queries: [item.query],
          }))),
        };
      }
      if (name === "get_chat_message_contexts") {
        openedIds = args.message_ids.map(String);
        const authorById = {
          "101": "@author1", "102": "@author2",
          "110": "@author0", "111": "@author0", "112": "@author0", "113": "@author0",
          "210": "@author1", "211": "@author1", "212": "@author1", "213": "@author1",
          "310": "@author2", "311": "@author2", "312": "@author2", "313": "@author2",
        };
        return {
          messages: openedIds.map(id => ({
            message_id: id,
            author: authorById[id] || "@unknown",
            text: "Полный исходный текст сообщения " + id,
            text_truncated: false,
          })),
        };
      }
      return { messages: [] };
    },
  });

  assert.equal(result.attempted, true);
  assert.equal(result.searchCalls, 1);
  assert.equal(result.contextCalls, 1);
  assert.equal(searchArgs.queries.length, 6);
  assert.deepEqual(searchArgs.aspect_ids, [
    "requested_1", "requested_2", "requested_3", "requested_1", "requested_2", "requested_3",
  ]);
  assert.equal(new Set(searchArgs.queries).size, 6);
  assert.equal(openedIds.length, 14);
  assert.ok(openedIds.includes("210"));
  assert.ok(openedIds.includes("310"));
  assert.ok(result.remainingAspectIds.length < 3);
  assert.deepEqual(metrics.toolsUsed, ["search_chat_messages", "get_chat_message_contexts"]);
});

test("single-agent coverage follows normalized queries and reports actual author diversity", () => {
  const aspects = [
    { id: "scope", label: "Основная тема", focus: "Отдельная ветка" },
    { id: "outcomes", label: "Результаты", focus: "Состояние и обратная связь" },
  ];
  const metrics = {
    searchCalls: 0,
    toolsUsed: [],
    coverageSearches: [],
    invalidSearchMappings: 0,
    invalidSearchMappingDetails: [],
    evidenceById: new Map(),
    evidenceAspectMap: new Map(),
  };

  captureSingleAgentToolEvidence(metrics, "search_chat_messages", {
    query_results: [
      { query: "тест", matched_count: 2, returned_message_ids: ["101", "102"] },
      { query: "офлайн", matched_count: 1, returned_message_ids: ["102"] },
    ],
    messages: [
      {
        message_id: "101",
        author: "@alice",
        text: "Предложили отдельную ветку для тестирования.",
        matched_queries: ["тест"],
      },
      {
        message_id: "102",
        author: "@bob",
        text: "Бот был офлайн.",
        matched_queries: ["тест", "офлайн"],
      },
    ],
  }, {
    queries: [" тест ", "тест", "офлайн"],
    aspect_ids: ["scope", "outcomes", "outcomes"],
  }, aspects);

  captureSingleAgentToolEvidence(metrics, "get_chat_message_contexts", {
    messages: [
      { message_id: "101", author: "@alice", text: "Предложили отдельную ветку для тестирования.", text_truncated: false },
      { message_id: "102", author: "@bob", text: "Бот был офлайн.", text_truncated: false },
    ],
  }, { message_ids: [101, 102] }, aspects);

  const coverage = buildSingleAgentCoverage(metrics, aspects);
  assert.equal(metrics.invalidSearchMappings, 0);
  assert.deepEqual(coverage.map(item => item.verifiedSourceIds), [
    ["101", "102"],
    ["101", "102"],
  ]);
  assert.deepEqual(coverage.map(item => item.distinctAuthorCount), [2, 2]);
  assert.deepEqual(coverage.map(item => item.hasIndependentAuthorSupport), [true, true]);
  assert.deepEqual(coverage.map(item => item.searchDetails.length), [1, 2]);
  assert.deepEqual(coverage[1].searchDetails.map(item => item.query), ["тест", "офлайн"]);
  assert.deepEqual(coverage[1].searchDetails[1].verifiedSourceIds, ["102"]);
});

test("single-agent evidence mapping rejects ambiguous aspect associations with a reason", () => {
  const aspects = [
    { id: "scope", label: "Основная тема", focus: "Тема" },
    { id: "outcomes", label: "Результаты", focus: "Итог" },
  ];
  const metrics = {
    searchCalls: 0,
    toolsUsed: [],
    coverageSearches: [],
    invalidSearchMappings: 0,
    evidenceById: new Map(),
    evidenceAspectMap: new Map(),
  };

  captureSingleAgentToolEvidence(metrics, "search_chat_messages", {
    query_results: [
      { query: "общий поиск", matched_count: 1, returned_message_ids: ["101"] },
    ],
    messages: [
      { message_id: "101", author: "@alice", text: "Фрагмент.", matched_queries: ["общий поиск"] },
    ],
  }, { queries: ["общий поиск"] }, aspects);

  assert.equal(metrics.invalidSearchMappings, 1);
  assert.equal(metrics.invalidSearchMappingDetails[0].reason, "aspect_id_count_mismatch");
  assert.equal(metrics.coverageSearches.length, 0);
  assert.equal(metrics.evidenceById.get("101").verified, false);
});


test("single-agent mapping diagnostics preserve raw query and aspect ID counts", () => {
  const aspects = [
    { id: "scope", label: "Основная тема", focus: "Ветка тестирования" },
    { id: "outcomes", label: "Результаты", focus: "Состояние и обратная связь" },
  ];
  const metrics = {
    searchCalls: 0,
    toolsUsed: [],
    coverageSearches: [],
    invalidSearchMappings: 0,
    invalidSearchMappingDetails: [],
    evidenceById: new Map(),
    evidenceAspectMap: new Map(),
  };

  captureSingleAgentToolEvidence(metrics, "search_chat_messages", {
    query_results: [
      { query: "бот", matched_count: 1, returned_message_ids: ["101"] },
      { query: "офлайн", matched_count: 1, returned_message_ids: ["102"] },
      { query: "выдумывает", matched_count: 1, returned_message_ids: ["103"] },
    ],
    messages: [
      { message_id: "101", author: "@alice", text: "Тестирование бота.", matched_queries: ["бот"] },
      { message_id: "102", author: "@bob", text: "Он офлайн.", matched_queries: ["офлайн"] },
      { message_id: "103", author: "@carol", text: "Он выдумывает.", matched_queries: ["выдумывает"] },
    ],
  }, {
    queries: ["бот", "офлайн", "выдумывает"],
    aspect_ids: ["outcomes"],
  }, aspects);

  assert.equal(metrics.invalidSearchMappings, 1);
  assert.equal(metrics.invalidSearchMappingDetails[0].reason, "aspect_id_count_mismatch");
  assert.equal(metrics.invalidSearchMappingDetails[0].requestedQueryCount, 3);
  assert.equal(metrics.invalidSearchMappingDetails[0].providedAspectIdCount, 1);
  assert.equal(metrics.invalidSearchMappingDetails[0].returnedQueryCount, 3);
  assert.equal(metrics.coverageSearches.length, 0);
  assert.equal(metrics.evidenceById.size, 3);
});

test("single-agent coverage never counts MIB as an independent human author", () => {
  const aspects = [{ id: "feedback", label: "Отзывы участников", focus: "Мнения о качестве." }];
  const metrics = {
    coverageSearches: [{
      aspectId: "feedback",
      query: "качество",
      matchedCount: 3,
      returnedMessageIds: ["801", "802", "803"],
    }, {
      aspectId: "bot_only",
      query: "ответ MIB",
      matchedCount: 1,
      returnedMessageIds: ["803"],
    }],
    evidenceById: new Map([
      ["801", { message_id: "801", author: "@alice", sender_type: "user", text: "Работает хорошо.", verified: true }],
      ["802", { message_id: "802", author: "@bob", sender_type: "user", text: "Мне тоже нравится.", verified: true }],
      ["803", { message_id: "803", author: "MIB", sender_type: "bot", text: "Я помог участникам.", verified: true }],
    ]),
    evidenceAspectMap: new Map([
      ["801", new Set(["feedback"])],
      ["802", new Set(["feedback"])],
      ["803", new Set(["feedback", "bot_only"])],
    ]),
  };
  const coverage = buildSingleAgentCoverage(metrics, aspects)[0];
  assert.equal(coverage.verifiedSourceCount, 3);
  assert.equal(coverage.verifiedHumanSourceCount, 2);
  assert.equal(coverage.verifiedBotSourceCount, 1);
  assert.equal(coverage.distinctAuthorCount, 2);
  assert.equal(coverage.distinctHumanAuthorCount, 2);
  assert.equal(coverage.hasIndependentAuthorSupport, true);

  const botOnly = buildSingleAgentCoverage(metrics, [
    { id: "bot_only", label: "Ответ MIB", focus: "Что сообщил бот." },
  ])[0];
  assert.equal(botOnly.verifiedSourceCount, 1);
  assert.equal(botOnly.verifiedHumanSourceCount, 0);
  assert.equal(botOnly.verifiedBotSourceCount, 1);
  assert.equal(botOnly.distinctAuthorCount, 0);
  assert.equal(botOnly.hasIndependentAuthorSupport, false);
});

