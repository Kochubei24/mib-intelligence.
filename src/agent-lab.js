import { randomUUID, timingSafeEqual } from "node:crypto";

export const MAX_BODY_BYTES = 64_000;
export const MAX_QUESTION_CHARS = 10_000;

const AGENT_LAB_BRANCH = "feat/agent-core-preview-lab";
const AGENT_LAB_EXECUTION_LOCK_KEY = "734921806252";
const AGENT_LAB_EXECUTION_LEASE_KEY = "global";
export const AGENT_LAB_EXECUTION_LEASE_MS = 210_000;
export const AGENT_LAB_REQUEST_BUDGET_MS = 150_000;

export const PRODUCTION_SINGLE_AGENT_REQUEST_DEADLINE_MS = 30_000;
export const PRODUCTION_SINGLE_AGENT_CONFIG = Object.freeze({
  maxModelCalls: 4,
  maxToolCalls: 3,
  maxTokens: 800,
  reasoningEffort: "medium",
  requireToolCallOnFirstStep: true,
  maxModelRequestTimeoutMs: 20_000,
  maxModelRetries: 0,
});


const LAB_TOOL_NAMES = Object.freeze([
  "search_chat_messages",
  "count_chat_participants",
  "get_chat_participant_profile",
  "get_chat_message_contexts",
  "get_chat_message_context",
  "get_selected_topic_message_context",
  "get_selected_topic_sources",
  "search_selected_topic_messages",
  "count_selected_topic_participants",
]);

function settingsObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function boundedInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.trunc(number)));
}

function boundedText(value, fallback, maximum) {
  if (value == null) return fallback;
  return String(value).slice(0, maximum);
}

function booleanValue(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeRoleSettings(value, fallback, limits = {}) {
  const source = settingsObject(value);
  return {
    maxModelCalls: boundedInteger(source.maxModelCalls, fallback.maxModelCalls, 1, limits.maxModelCalls || 18),
    maxToolCalls: boundedInteger(source.maxToolCalls, fallback.maxToolCalls, 0, 8),
    maxTokens: boundedInteger(source.maxTokens, fallback.maxTokens, 128, 8_192),
    reasoningEffort: ["minimal", "low", "medium", "high"].includes(source.reasoningEffort)
      ? source.reasoningEffort
      : fallback.reasoningEffort,
    requireToolCallOnFirstStep: booleanValue(source.requireToolCallOnFirstStep, fallback.requireToolCallOnFirstStep),
    maxModelRequestTimeoutMs: boundedInteger(source.maxModelRequestTimeoutMs, fallback.maxModelRequestTimeoutMs, 1_000, 55_000),
    maxModelRetries: boundedInteger(source.maxModelRetries, fallback.maxModelRetries, 0, 2),
    minToolExecutionBudgetMs: boundedInteger(source.minToolExecutionBudgetMs, fallback.minToolExecutionBudgetMs, 0, 50_000),
    retryBaseDelayMs: boundedInteger(source.retryBaseDelayMs, fallback.retryBaseDelayMs, 100, 10_000),
    retryMaxDelayMs: boundedInteger(source.retryMaxDelayMs, fallback.retryMaxDelayMs, 100, 30_000),
    retryJitter: booleanValue(source.retryJitter, fallback.retryJitter),
  };
}

export function getDefaultAgentLabSettings(mode = "history") {
  const productionSingle = mode === "production_single";
  const conversation = mode === "conversation";
  const topic = mode === "topic";
  const agent = productionSingle
    ? { maxModelCalls: 4, maxToolCalls: 3, maxTokens: 800, reasoningEffort: "medium", requireToolCallOnFirstStep: true, maxModelRequestTimeoutMs: 20_000, maxModelRetries: 0, minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true }
    : conversation
      ? { maxModelCalls: 4, maxToolCalls: 3, maxTokens: 700, reasoningEffort: "medium", requireToolCallOnFirstStep: false, maxModelRequestTimeoutMs: 20_000, maxModelRetries: 0, minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true }
      : topic
        ? { maxModelCalls: 18, maxToolCalls: 5, maxTokens: 6_400, reasoningEffort: "medium", requireToolCallOnFirstStep: true, maxModelRequestTimeoutMs: 35_000, maxModelRetries: 2, minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true }
        : mode === "history"
          ? { maxModelCalls: 18, maxToolCalls: 8, maxTokens: 6_400, reasoningEffort: "medium", requireToolCallOnFirstStep: true, maxModelRequestTimeoutMs: 35_000, maxModelRetries: 2, minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true }
          : { maxModelCalls: 18, maxToolCalls: 5, maxTokens: 6_400, reasoningEffort: "medium", requireToolCallOnFirstStep: false, maxModelRequestTimeoutMs: 35_000, maxModelRetries: 2, minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true };

  return {
    model: {
      name: "",
      reasoningEffort: "inherit",
      requestTimeoutMs: productionSingle || conversation ? 20_000 : 35_000,
      retryDelaysMs: productionSingle || conversation ? [2_000, 5_000, 10_000] : [],
    },
    agent,
    runtime: {
      requestDeadlineMs: productionSingle || conversation ? 30_000 : AGENT_LAB_REQUEST_BUDGET_MS,
      toolExecutionHeadroomMs: 0,
    },
    history: {
      defaultPeriodHours: 6,
      transcriptMaxMessages: 200,
      transcriptMaxCharacters: 20_000,
      maxMessageCharacters: 500,
      includeTopicMemory: true,
    },
    research: {
      dynamicPlanner: "auto",
      plannerThresholdCharacters: 700,
      adaptiveRecovery: mode === "multi_history" || mode === "multi_judge" ? "auto" : "off",
      researcherIds: ["archivist", "auditor"],
      gapClosure: true,
      structuredCoordinator: true,
      researcherHandoff: true,
      judgeGapClosure: true,
      maxProviderRequests: 54,
      maxConcurrentRequests: 1,
      plannerMaxAspects: 8,
      plannerMaxSearchTerms: 6,
      plannerMaxAcceptanceCriteria: 5,
      plannerMaxTokens: 2_000,
      plannerRequestTimeoutMs: 12_000,
      plannerReasoningEffort: "medium",
      recoveryMaxQueries: 8,
      recoveryMaxQueriesPerAspect: 2,
      recoveryMaxTokens: 1_200,
      recoveryRequestTimeoutMs: 12_000,
      recoveryReasoningEffort: "medium",
      recoveryMaxQueryLength: 100,
      recoveryMaxPriorSearches: 36,
      recoveryMaxResearcherReports: 2,
      recoveryMaxReportCharacters: 2_200,
      recoveryMaxEvidenceSamplesPerAspect: 2,
      recoveryMaxEvidenceCharacters: 520,
      recoveryMaxSearchTermsPerAspect: 6,
      recoveryMaxCriteriaPerAspect: 5,
      gapClosureMaxQueries: 8,
      gapClosureMaxQueriesPerAspect: 4,
      coordinatorEvidenceMaxSources: 40,
      semanticAuditEnabled: true,
      semanticAuditBatchSize: 12,
      semanticAuditMaxBatches: 5,
      semanticAuditMaxRetries: 2,
      semanticAuditRequestTimeoutMs: 14_000,
      semanticAuditMaxTokens: 3_200,
      semanticAuditMaxClaims: 40,
      semanticAuditReasoningEffort: "medium",
      semanticAuditRetryBaseDelayMs: 1_000,
      semanticAuditRetryMaxDelayMs: 4_000,
      semanticAuditRetryJitter: false,
    },
    roles: {
      backupResearcher: {
        maxModelCalls: 8, maxToolCalls: 4, maxTokens: 3_200, reasoningEffort: "medium",
        requireToolCallOnFirstStep: true, maxModelRequestTimeoutMs: 12_000, maxModelRetries: 0,
        minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true,
      },
      coordinator: {
        maxModelCalls: 2, maxToolCalls: 0, maxTokens: 4_000, reasoningEffort: "low",
        requireToolCallOnFirstStep: false, maxModelRequestTimeoutMs: 18_000, maxModelRetries: 1,
        minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true,
      },
      archivist: {
        maxModelCalls: 8, maxToolCalls: 5, maxTokens: 3_200, reasoningEffort: "low",
        requireToolCallOnFirstStep: true, maxModelRequestTimeoutMs: 18_000, maxModelRetries: 2,
        minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true,
      },
      auditor: {
        maxModelCalls: 8, maxToolCalls: 5, maxTokens: 3_200, reasoningEffort: "low",
        requireToolCallOnFirstStep: true, maxModelRequestTimeoutMs: 18_000, maxModelRetries: 2,
        minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true,
      },
      judge: {
        enabled: mode === "multi_judge",
        maxModelCalls: 1, maxToolCalls: 0, maxTokens: 2_200, reasoningEffort: "low",
        requireToolCallOnFirstStep: false, maxModelRequestTimeoutMs: 15_000, maxModelRetries: 1,
        minToolExecutionBudgetMs: 0, retryBaseDelayMs: 1_000, retryMaxDelayMs: 4_000, retryJitter: true,
        threshold: 99,
        maxRetrievalRounds: 2,
        maxQueriesPerRound: 6,
        maxQueriesPerAspect: 2,
        maxQueryLength: 100,
      },
    },
    tools: {
      enabled: [...LAB_TOOL_NAMES],
      searchMaxQueries: 8,
      searchQueryMaxCharacters: 100,
      searchPerSideLimit: 2,
      searchResultLimit: 35,
      searchExcerptMaxCharacters: 120,
      batchContextMaxMessages: 15,
      batchContextMessageCharacters: 500,
      singleContextMaxCharacters: 4_096,
      adjacentContextMaxCharacters: 350,
      defaultBeforeContextMessages: 3,
      defaultAfterContextMessages: 3,
      selectedTopicSearchResultLimit: 12,
      selectedTopicSourceMaxMessages: 80,
      selectedTopicSourceMessageCharacters: 500,
      participantProfileCandidateLimit: 6,
    },
    prompts: {
      personalityOverride: "",
      historySystemOverride: "",
      conversationSystemOverride: "",
      researcherCommonOverride: "",
      archivistInstructionsOverride: "",
      auditorInstructionsOverride: "",
      backupResearcherInstructionsOverride: "",
      coordinatorSystemOverride: "",
      judgeSystemOverride: "",
      semanticAuditSystemOverride: "",
      semanticAuditAppend: "",
      plannerSystemOverride: "",
      plannerAppend: "",
      recoverySystemOverride: "",
      recoveryAppend: "",
      personalityAppend: "",
      conversationAppend: "",
      historyAppend: "",
      researcherAppend: "",
      archivistAppend: "",
      auditorAppend: "",
      backupResearcherAppend: "",
      coordinatorAppend: "",
      judgeAppend: "",
    },
    output: {
      maxAnswerCharacters: 12_000,
      includeExecutionDetails: true,
    },
  };
}

export function normalizeAgentLabSettings(value, mode = "history") {
  const source = settingsObject(value);
  const defaults = getDefaultAgentLabSettings(mode);
  const model = settingsObject(source.model);
  const runtime = settingsObject(source.runtime);
  const history = settingsObject(source.history);
  const research = settingsObject(source.research);
  const roles = settingsObject(source.roles);
  const tools = settingsObject(source.tools);
  const prompts = settingsObject(source.prompts);
  const output = settingsObject(source.output);
  const retryDelays = Array.isArray(model.retryDelaysMs)
    ? model.retryDelaysMs.slice(0, 3).map(item => boundedInteger(item, 2_000, 250, 30_000))
    : defaults.model.retryDelaysMs;

  const normalizedTools = Array.isArray(tools.enabled)
    ? [...new Set(tools.enabled.map(String).filter(name => LAB_TOOL_NAMES.includes(name)))]
    : [...defaults.tools.enabled];

  return {
    model: {
      name: (() => {
        const name = boundedText(model.name, defaults.model.name, 120).trim();
        if (name && !/^gemini-[a-z0-9.-]{1,64}$/u.test(name)) {
          throw new Error("Имя модели должно быть корректным Gemini model ID.");
        }
        return name;
      })(),
      reasoningEffort: ["inherit", "minimal", "low", "medium", "high"].includes(model.reasoningEffort)
        ? model.reasoningEffort
        : defaults.model.reasoningEffort,
      requestTimeoutMs: boundedInteger(model.requestTimeoutMs, defaults.model.requestTimeoutMs, 1_000, 55_000),
      retryDelaysMs: retryDelays,
    },
    agent: normalizeRoleSettings(source.agent, defaults.agent, { maxModelCalls: 18 }),
    runtime: {
      requestDeadlineMs: boundedInteger(runtime.requestDeadlineMs, defaults.runtime.requestDeadlineMs, 5_000, AGENT_LAB_REQUEST_BUDGET_MS),
      toolExecutionHeadroomMs: boundedInteger(runtime.toolExecutionHeadroomMs, defaults.runtime.toolExecutionHeadroomMs, 0, 50_000),
    },
    history: {
      defaultPeriodHours: boundedInteger(history.defaultPeriodHours, defaults.history.defaultPeriodHours, 1, 720),
      transcriptMaxMessages: boundedInteger(history.transcriptMaxMessages, defaults.history.transcriptMaxMessages, 1, 500),
      transcriptMaxCharacters: boundedInteger(history.transcriptMaxCharacters, defaults.history.transcriptMaxCharacters, 1_000, 60_000),
      maxMessageCharacters: boundedInteger(history.maxMessageCharacters, defaults.history.maxMessageCharacters, 50, 4_096),
      includeTopicMemory: booleanValue(history.includeTopicMemory, defaults.history.includeTopicMemory),
    },
    research: {
      dynamicPlanner: ["auto", "on", "off"].includes(research.dynamicPlanner) ? research.dynamicPlanner : defaults.research.dynamicPlanner,
      plannerThresholdCharacters: boundedInteger(research.plannerThresholdCharacters, defaults.research.plannerThresholdCharacters, 100, 10_000),
      adaptiveRecovery: ["auto", "on", "off"].includes(research.adaptiveRecovery) ? research.adaptiveRecovery : defaults.research.adaptiveRecovery,
      researcherIds: (() => {
        const selected = Array.isArray(research.researcherIds)
          ? [...new Set(research.researcherIds.map(String).filter(id => ["archivist", "auditor"].includes(id)))]
          : [...defaults.research.researcherIds];
        if (!selected.length) throw new Error("Включи хотя бы одного исследователя: Архивиста или Аудитора.");
        return selected;
      })(),
      gapClosure: booleanValue(research.gapClosure, defaults.research.gapClosure),
      structuredCoordinator: booleanValue(research.structuredCoordinator, defaults.research.structuredCoordinator),
      researcherHandoff: booleanValue(research.researcherHandoff, defaults.research.researcherHandoff),
      judgeGapClosure: booleanValue(research.judgeGapClosure, defaults.research.judgeGapClosure),
      maxProviderRequests: boundedInteger(research.maxProviderRequests, defaults.research.maxProviderRequests, 1, 54),
      maxConcurrentRequests: boundedInteger(research.maxConcurrentRequests, defaults.research.maxConcurrentRequests, 1, 2),
      plannerMaxAspects: boundedInteger(research.plannerMaxAspects, defaults.research.plannerMaxAspects, 1, 8),
      plannerMaxSearchTerms: boundedInteger(research.plannerMaxSearchTerms, defaults.research.plannerMaxSearchTerms, 1, 6),
      plannerMaxAcceptanceCriteria: boundedInteger(research.plannerMaxAcceptanceCriteria, defaults.research.plannerMaxAcceptanceCriteria, 1, 5),
      plannerMaxTokens: boundedInteger(research.plannerMaxTokens, defaults.research.plannerMaxTokens, 128, 8_192),
      plannerRequestTimeoutMs: boundedInteger(research.plannerRequestTimeoutMs, defaults.research.plannerRequestTimeoutMs, 2_500, 30_000),
      plannerReasoningEffort: ["minimal", "low", "medium", "high"].includes(research.plannerReasoningEffort)
        ? research.plannerReasoningEffort
        : defaults.research.plannerReasoningEffort,
      recoveryMaxQueries: boundedInteger(research.recoveryMaxQueries, defaults.research.recoveryMaxQueries, 1, 8),
      recoveryMaxQueriesPerAspect: boundedInteger(research.recoveryMaxQueriesPerAspect, defaults.research.recoveryMaxQueriesPerAspect, 1, 2),
      recoveryMaxTokens: boundedInteger(research.recoveryMaxTokens, defaults.research.recoveryMaxTokens, 128, 8_192),
      recoveryRequestTimeoutMs: boundedInteger(research.recoveryRequestTimeoutMs, defaults.research.recoveryRequestTimeoutMs, 3_000, 30_000),
      recoveryReasoningEffort: ["minimal", "low", "medium", "high"].includes(research.recoveryReasoningEffort)
        ? research.recoveryReasoningEffort
        : defaults.research.recoveryReasoningEffort,
      recoveryMaxQueryLength: boundedInteger(research.recoveryMaxQueryLength, defaults.research.recoveryMaxQueryLength, 10, 200),
      recoveryMaxPriorSearches: boundedInteger(research.recoveryMaxPriorSearches, defaults.research.recoveryMaxPriorSearches, 1, 100),
      recoveryMaxResearcherReports: boundedInteger(research.recoveryMaxResearcherReports, defaults.research.recoveryMaxResearcherReports, 1, 4),
      recoveryMaxReportCharacters: boundedInteger(research.recoveryMaxReportCharacters, defaults.research.recoveryMaxReportCharacters, 200, 5_000),
      recoveryMaxEvidenceSamplesPerAspect: boundedInteger(research.recoveryMaxEvidenceSamplesPerAspect, defaults.research.recoveryMaxEvidenceSamplesPerAspect, 1, 10),
      recoveryMaxEvidenceCharacters: boundedInteger(research.recoveryMaxEvidenceCharacters, defaults.research.recoveryMaxEvidenceCharacters, 100, 2_000),
      recoveryMaxSearchTermsPerAspect: boundedInteger(research.recoveryMaxSearchTermsPerAspect, defaults.research.recoveryMaxSearchTermsPerAspect, 1, 8),
      recoveryMaxCriteriaPerAspect: boundedInteger(research.recoveryMaxCriteriaPerAspect, defaults.research.recoveryMaxCriteriaPerAspect, 1, 8),
      gapClosureMaxQueries: boundedInteger(research.gapClosureMaxQueries, defaults.research.gapClosureMaxQueries, 1, 8),
      gapClosureMaxQueriesPerAspect: boundedInteger(research.gapClosureMaxQueriesPerAspect, defaults.research.gapClosureMaxQueriesPerAspect, 1, 4),
      coordinatorEvidenceMaxSources: boundedInteger(research.coordinatorEvidenceMaxSources, defaults.research.coordinatorEvidenceMaxSources, 1, 80),
      semanticAuditEnabled: booleanValue(research.semanticAuditEnabled, defaults.research.semanticAuditEnabled),
      semanticAuditBatchSize: boundedInteger(research.semanticAuditBatchSize, defaults.research.semanticAuditBatchSize, 1, 20),
      semanticAuditMaxBatches: boundedInteger(research.semanticAuditMaxBatches, defaults.research.semanticAuditMaxBatches, 1, 5),
      semanticAuditMaxRetries: boundedInteger(research.semanticAuditMaxRetries, defaults.research.semanticAuditMaxRetries, 0, 3),
      semanticAuditRequestTimeoutMs: boundedInteger(research.semanticAuditRequestTimeoutMs, defaults.research.semanticAuditRequestTimeoutMs, 3_500, 30_000),
      semanticAuditMaxTokens: boundedInteger(research.semanticAuditMaxTokens, defaults.research.semanticAuditMaxTokens, 128, 8_192),
      semanticAuditMaxClaims: boundedInteger(research.semanticAuditMaxClaims, defaults.research.semanticAuditMaxClaims, 1, 80),
      semanticAuditReasoningEffort: ["minimal", "low", "medium", "high"].includes(research.semanticAuditReasoningEffort)
        ? research.semanticAuditReasoningEffort
        : defaults.research.semanticAuditReasoningEffort,
      semanticAuditRetryBaseDelayMs: boundedInteger(research.semanticAuditRetryBaseDelayMs, defaults.research.semanticAuditRetryBaseDelayMs, 100, 10_000),
      semanticAuditRetryMaxDelayMs: boundedInteger(research.semanticAuditRetryMaxDelayMs, defaults.research.semanticAuditRetryMaxDelayMs, 100, 30_000),
      semanticAuditRetryJitter: booleanValue(research.semanticAuditRetryJitter, defaults.research.semanticAuditRetryJitter),
    },
    roles: {
      archivist: normalizeRoleSettings(roles.archivist, defaults.roles.archivist),
      auditor: normalizeRoleSettings(roles.auditor, defaults.roles.auditor),
      backupResearcher: normalizeRoleSettings(roles.backupResearcher, defaults.roles.backupResearcher),
      coordinator: normalizeRoleSettings(roles.coordinator, defaults.roles.coordinator, { maxModelCalls: 6 }),
      judge: {
        ...normalizeRoleSettings(roles.judge, defaults.roles.judge, { maxModelCalls: 6 }),
        enabled: booleanValue(settingsObject(roles.judge).enabled, defaults.roles.judge.enabled),
        maxToolCalls: 0,
        threshold: boundedInteger(settingsObject(roles.judge).threshold, defaults.roles.judge.threshold, 70, 100),
        maxRetrievalRounds: boundedInteger(settingsObject(roles.judge).maxRetrievalRounds, defaults.roles.judge.maxRetrievalRounds, 0, 3),
        maxQueriesPerRound: boundedInteger(settingsObject(roles.judge).maxQueriesPerRound, defaults.roles.judge.maxQueriesPerRound, 1, 8),
        maxQueriesPerAspect: boundedInteger(settingsObject(roles.judge).maxQueriesPerAspect, defaults.roles.judge.maxQueriesPerAspect, 1, 4),
        maxQueryLength: boundedInteger(settingsObject(roles.judge).maxQueryLength, defaults.roles.judge.maxQueryLength, 10, 200),
      },
    },
    tools: {
      enabled: normalizedTools,
      searchMaxQueries: boundedInteger(tools.searchMaxQueries, defaults.tools.searchMaxQueries, 1, 8),
      searchQueryMaxCharacters: boundedInteger(tools.searchQueryMaxCharacters, defaults.tools.searchQueryMaxCharacters, 20, 100),
      searchPerSideLimit: boundedInteger(tools.searchPerSideLimit, defaults.tools.searchPerSideLimit, 1, 5),
      searchResultLimit: boundedInteger(tools.searchResultLimit, defaults.tools.searchResultLimit, 1, 80),
      searchExcerptMaxCharacters: boundedInteger(tools.searchExcerptMaxCharacters, defaults.tools.searchExcerptMaxCharacters, 40, 1_000),
      batchContextMaxMessages: boundedInteger(tools.batchContextMaxMessages, defaults.tools.batchContextMaxMessages, 1, 50),
      batchContextMessageCharacters: boundedInteger(tools.batchContextMessageCharacters, defaults.tools.batchContextMessageCharacters, 50, 4_096),
      singleContextMaxCharacters: boundedInteger(tools.singleContextMaxCharacters, defaults.tools.singleContextMaxCharacters, 100, 4_096),
      adjacentContextMaxCharacters: boundedInteger(tools.adjacentContextMaxCharacters, defaults.tools.adjacentContextMaxCharacters, 50, 2_048),
      defaultBeforeContextMessages: boundedInteger(tools.defaultBeforeContextMessages, defaults.tools.defaultBeforeContextMessages, 0, 5),
      defaultAfterContextMessages: boundedInteger(tools.defaultAfterContextMessages, defaults.tools.defaultAfterContextMessages, 0, 5),
      selectedTopicSearchResultLimit: boundedInteger(tools.selectedTopicSearchResultLimit, defaults.tools.selectedTopicSearchResultLimit, 1, 50),
      selectedTopicSourceMaxMessages: boundedInteger(tools.selectedTopicSourceMaxMessages, defaults.tools.selectedTopicSourceMaxMessages, 1, 80),
      selectedTopicSourceMessageCharacters: boundedInteger(tools.selectedTopicSourceMessageCharacters, defaults.tools.selectedTopicSourceMessageCharacters, 50, 4_096),
      participantProfileCandidateLimit: boundedInteger(tools.participantProfileCandidateLimit, defaults.tools.participantProfileCandidateLimit, 1, 20),
    },
    prompts: {
      personalityOverride: boundedText(prompts.personalityOverride, defaults.prompts.personalityOverride, 12_000),
      historySystemOverride: boundedText(prompts.historySystemOverride, defaults.prompts.historySystemOverride, 12_000),
      conversationSystemOverride: boundedText(prompts.conversationSystemOverride, defaults.prompts.conversationSystemOverride, 12_000),
      researcherCommonOverride: boundedText(prompts.researcherCommonOverride, defaults.prompts.researcherCommonOverride, 12_000),
      archivistInstructionsOverride: boundedText(prompts.archivistInstructionsOverride, defaults.prompts.archivistInstructionsOverride, 12_000),
      auditorInstructionsOverride: boundedText(prompts.auditorInstructionsOverride, defaults.prompts.auditorInstructionsOverride, 12_000),
      backupResearcherInstructionsOverride: boundedText(prompts.backupResearcherInstructionsOverride, defaults.prompts.backupResearcherInstructionsOverride, 12_000),
      coordinatorSystemOverride: boundedText(prompts.coordinatorSystemOverride, defaults.prompts.coordinatorSystemOverride, 12_000),
      judgeSystemOverride: boundedText(prompts.judgeSystemOverride, defaults.prompts.judgeSystemOverride, 12_000),
      semanticAuditSystemOverride: boundedText(prompts.semanticAuditSystemOverride, defaults.prompts.semanticAuditSystemOverride, 12_000),
      semanticAuditAppend: boundedText(prompts.semanticAuditAppend, defaults.prompts.semanticAuditAppend, 6_000),
      plannerSystemOverride: boundedText(prompts.plannerSystemOverride, defaults.prompts.plannerSystemOverride, 12_000),
      plannerAppend: boundedText(prompts.plannerAppend, defaults.prompts.plannerAppend, 6_000),
      recoverySystemOverride: boundedText(prompts.recoverySystemOverride, defaults.prompts.recoverySystemOverride, 12_000),
      recoveryAppend: boundedText(prompts.recoveryAppend, defaults.prompts.recoveryAppend, 6_000),
      personalityAppend: boundedText(prompts.personalityAppend, defaults.prompts.personalityAppend, 6_000),
      conversationAppend: boundedText(prompts.conversationAppend, defaults.prompts.conversationAppend, 6_000),
      historyAppend: boundedText(prompts.historyAppend, defaults.prompts.historyAppend, 6_000),
      researcherAppend: boundedText(prompts.researcherAppend, defaults.prompts.researcherAppend, 6_000),
      archivistAppend: boundedText(prompts.archivistAppend, defaults.prompts.archivistAppend, 6_000),
      auditorAppend: boundedText(prompts.auditorAppend, defaults.prompts.auditorAppend, 6_000),
      backupResearcherAppend: boundedText(prompts.backupResearcherAppend, defaults.prompts.backupResearcherAppend, 6_000),
      coordinatorAppend: boundedText(prompts.coordinatorAppend, defaults.prompts.coordinatorAppend, 6_000),
      judgeAppend: boundedText(prompts.judgeAppend, defaults.prompts.judgeAppend, 6_000),
    },
    output: {
      maxAnswerCharacters: boundedInteger(output.maxAnswerCharacters, defaults.output.maxAnswerCharacters, 100, 20_000),
      includeExecutionDetails: booleanValue(output.includeExecutionDetails, defaults.output.includeExecutionDetails),
    },
  };
}

export function getAgentLabToolExecutionHeadroomMs(env = {}) {
  const configured = Number(env.DB_STATEMENT_TIMEOUT_MS || 15_000);
  const statementTimeoutMs = Number.isSafeInteger(configured) && configured > 0
    ? configured
    : 15_000;
  const finalResponseReserveMs = 5_000;
  return Math.min(AGENT_LAB_REQUEST_BUDGET_MS, statementTimeoutMs + finalResponseReserveMs);
}

export function isNeonPooledConnectionString(connectionString) {
  if (typeof connectionString !== "string" || !connectionString) return false;
  try {
    const hostname = new URL(connectionString).hostname.toLowerCase();
    const endpointLabel = hostname.split(".")[0] || "";
    return endpointLabel.endsWith("-pooler");
  } catch {
    return false;
  }
}

export async function acquireAgentLabExecutionLease(db) {
  if (typeof db?.pool?.query !== "function") {
    throw new TypeError("Agent Lab requires a PostgreSQL pool for its execution lease");
  }

  const ownerToken = randomUUID();
  const result = await db.pool.query(
    `INSERT INTO agent_lab_execution_leases (lock_key, owner_token, expires_at, acquired_at)
     VALUES ($1, $2::uuid, NOW() + ($3::bigint * INTERVAL '1 millisecond'), NOW())
     ON CONFLICT (lock_key) DO UPDATE
       SET owner_token = EXCLUDED.owner_token,
           expires_at = EXCLUDED.expires_at,
           acquired_at = NOW()
       WHERE agent_lab_execution_leases.expires_at <= NOW()
     RETURNING owner_token`,
    [AGENT_LAB_EXECUTION_LEASE_KEY, ownerToken, AGENT_LAB_EXECUTION_LEASE_MS],
  );

  if (result.rows?.[0]?.owner_token !== ownerToken) return null;

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    const deletion = await db.pool.query(
      "DELETE FROM agent_lab_execution_leases WHERE lock_key = $1 AND owner_token = $2::uuid RETURNING lock_key",
      [AGENT_LAB_EXECUTION_LEASE_KEY, ownerToken],
    );
    if (deletion.rowCount !== 1) {
      throw new Error("Agent Lab execution lease was no longer owned by this request");
    }
  };
}

export async function acquireAgentLabExecutionLock(db, {
  databaseUrl = process.env.DATABASE_URL,
} = {}) {
  // Neon routes -pooler endpoints through PgBouncer transaction mode. A
  // session-level advisory lock cannot safely span the model/tool requests
  // there, so use an owner-token lease updated by short standalone statements.
  if (isNeonPooledConnectionString(databaseUrl)) {
    return acquireAgentLabExecutionLease(db);
  }

  if (typeof db?.pool?.connect !== "function") {
    throw new TypeError("Agent Lab requires a PostgreSQL pool for its execution lock");
  }

  const client = await db.pool.connect();
  try {
    const result = await client.query(
      "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
      [AGENT_LAB_EXECUTION_LOCK_KEY],
    );
    if (result.rows?.[0]?.acquired !== true) {
      client.release();
      return null;
    }

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      let releaseError = null;
      try {
        const unlock = await client.query(
          "SELECT pg_advisory_unlock($1::bigint) AS released",
          [AGENT_LAB_EXECUTION_LOCK_KEY],
        );
        if (unlock.rows?.[0]?.released !== true) {
          throw new Error("Agent Lab PostgreSQL execution lock was not released by its owning session");
        }
      } catch (error) {
        releaseError = error;
      }
      // Never return a session with a possibly-held advisory lock to the pool.
      if (releaseError) client.release(true);
      else client.release();
      if (releaseError) throw releaseError;
    };
  } catch (error) {
    client.release(true);
    throw error;
  }
}

export function isAgentLabEnvironmentEnabled(env) {
  return Boolean(
    env &&
    env.VERCEL_ENV === "preview" &&
    env.VERCEL_GIT_COMMIT_REF === AGENT_LAB_BRANCH &&
    env.AGENT_LAB_ENABLED === "1"
  );
}

export function agentLabTokenMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !provided || !expected) {
    return false;
  }
  const left = Buffer.from(provided, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function extractAgentLabBearerToken(value) {
  if (typeof value !== "string") return "";
  const authorization = value.trim();
  if (authorization.slice(0, 6).toLowerCase() !== "bearer") return "";
  if (!authorization[6] || authorization[6].trim() !== "") return "";
  const token = authorization.slice(7).trim();
  if (!token || [...token].some(character => character.trim() === "")) return "";
  return token;
}

export function normalizeAgentLabRequest(body) {
  let value = body;
  if (Buffer.isBuffer(value)) value = value.toString("utf8");
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") > MAX_BODY_BYTES) throw new Error("Запрос слишком большой.");
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("Ожидается корректный JSON.");
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Ожидается JSON-объект.");
  }
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_BODY_BYTES) {
    throw new Error("Запрос слишком большой.");
  }

  const mode = String(value.mode || "history").trim();
  if (!["topics", "conversation", "history", "production_single", "multi_history", "multi_judge", "topic"].includes(mode)) {
    throw new Error("Неизвестный режим испытания.");
  }
  if (mode === "topics") return { mode };

  const includeBenchmarkEvidence = value.includeBenchmarkEvidence === true;
  if (includeBenchmarkEvidence && !["history", "production_single", "multi_history", "multi_judge"].includes(mode)) {
    throw new Error("Экспорт benchmark-данных доступен только в режимах исследования истории.");
  }

  const question = String(value.question || "").trim();
  if (!question) throw new Error("Напиши вопрос для MIB.");
  if (question.length > MAX_QUESTION_CHARS) {
    throw new Error("Вопрос слишком длинный. Максимум 10 000 символов.");
  }

  const settings = value.settings == null ? null : normalizeAgentLabSettings(value.settings, mode);
  if (mode === "topic") {
    const topicNumber = Number(value.topicNumber);
    if (!Number.isSafeInteger(topicNumber) || topicNumber < 1 || topicNumber > 12) {
      throw new Error("Выбери корректный номер темы.");
    }
    return { mode, question, topicNumber, ...(settings ? { settings } : {}) };
  }
  return {
    mode,
    question,
    ...(includeBenchmarkEvidence ? { includeBenchmarkEvidence: true } : {}),
    ...(settings ? { settings } : {}),
  };
}
