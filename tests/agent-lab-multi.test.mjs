import test from "node:test";
import assert from "node:assert/strict";
import { runMultiAgentResearch } from "../src/agent-lab-multi.js";

const tools = [
  { name: "search_chat_messages", description: "search" },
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

test("multi-agent research runs two distinct investigators concurrently and coordinates their evidence", async () => {
  const stages = [];
  const prompts = [];
  let activeResearchers = 0;
  let peakResearchers = 0;
  let modelRequests = 0;
  const runAgentFn = async options => {
    stages.push(options.stage);
    prompts.push(options.messages[0].content);
    if (options.stage.endsWith("coordinator")) {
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

  assert.equal(peakResearchers, 2);
  assert.deepEqual(stages, [
    "agent-lab-multi-archivist",
    "agent-lab-multi-auditor",
    "agent-lab-multi-coordinator",
  ]);
  assert.notEqual(prompts[0], prompts[1]);
  assert.match(prompts[0], /Архивист/);
  assert.match(prompts[1], /Аудитор/);
  assert.match(result.text, /Единый ответ/);
  assert.equal(result.modelCalls, 3);
  assert.equal(result.toolCalls, 4);
  assert.equal(result.providerRequests, 3);
  assert.equal(modelRequests, 3);
  assert.equal(result.tokenUsage.totalTokens, 360);
  assert.equal(result.tokenUsage.cachedInputTokens, 30);
  assert.deepEqual(result.agents.map(agent => agent.status), ["completed", "completed", "completed"]);
  assert.deepEqual(result.toolNames, ["search_chat_messages", "get_chat_message_contexts"]);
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
  });

  assert.match(coordinatorInput, /ОТЧЁТ АУДИТОРА \(failed\)/);
  assert.match(coordinatorInput, /Temporary Gemini outage/);
  assert.equal(result.agents[1].status, "failed");
  assert.equal(result.agents[1].modelCalls, 1);
  assert.equal(result.agents[1].providerRequests, 2);
  assert.equal(result.agents[1].modelRetries, 1);
  assert.equal(result.agents[2].status, "completed");
  assert.match(result.text, /аудит не завершён/);
});


test("multi-agent coordinator failures preserve all role-level call metrics", async () => {
  let receivedAgentRuns;
  const runAgentFn = async options => {
    options.beforeModelCall();
    await options.modelRunner({}, { messages: [] }, { stage: options.stage });
    if (options.stage.endsWith("coordinator")) {
      const error = new Error("Coordinator unavailable");
      error.status = 503;
      throw error;
    }
    return { text: "Evidence report.", modelCalls: 1, modelRetries: 0 };
  };

  await assert.rejects(
    runMultiAgentResearch({
      question: "Что обсуждали?",
      chat: {},
      tools,
      executeTool: async () => null,
      modelRunner: async () => usageResult(),
      runAgentFn,
    }),
    error => {
      receivedAgentRuns = error.agentRuns;
      assert.equal(error.code, "AGENT_COORDINATOR_FAILED");
      return true;
    },
  );

  assert.deepEqual(receivedAgentRuns.map(agent => agent.status), ["completed", "completed", "failed"]);
  assert.equal(receivedAgentRuns[2].modelCalls, 1);
  assert.equal(receivedAgentRuns[2].providerRequests, 1);
  assert.equal(receivedAgentRuns[2].modelRetries, 0);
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
