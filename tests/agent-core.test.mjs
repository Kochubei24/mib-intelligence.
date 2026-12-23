import test from "node:test";
import assert from "node:assert/strict";
import { runAgent, extractAgentToolCalls } from "../src/agent-core.js";

function toolCall(name, args, id = "call-1") {
  return {
    choices: [{
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }],
      },
    }],
  };
}

test("agent returns a plain answer without calling tools", async () => {
  let calls = 0;
  const result = await runAgent({
    messages: [{ role: "user", content: "Привет" }],
    modelRunner: async () => {
      calls++;
      return { choices: [{ message: { content: "Привет! 🖤" } }] };
    },
    tools: [],
    executeTool: async () => null,
  });
  assert.equal(result.text, "Привет! 🖤");
  assert.equal(result.modelCalls, 1);
  assert.equal(calls, 1);
});

test("agent executes a requested tool and supplies its result to the next model call", async () => {
  const seen = [];
  let modelCalls = 0;
  const result = await runAgent({
    messages: [{ role: "user", content: "Сколько участников?" }],
    tools: [{ name: "count_people", description: "Count people", parameters: { type: "object", properties: {} } }],
    reasoningEffort: "medium",
    executeTool: async (name, args) => {
      assert.equal(name, "count_people");
      assert.deepEqual(args, {});
      return { participant_count: 4 };
    },
    modelRunner: async (_env, input) => {
      modelCalls++;
      seen.push(input.messages.at(-1));
      if (modelCalls === 1) {
        const response = toolCall("count_people", {});
        response.choices[0].message.gemini_metadata = { marker: "preserve-me" };
        return response;
      }
      assert.ok(input.messages.some(item => item.role === "assistant" && item.gemini_metadata?.marker === "preserve-me"));
      assert.ok(input.messages.some(item => item.role === "tool" && item.content.includes('"participant_count":4')));
      assert.equal(input.tool_choice, "auto");
      assert.equal(input.reasoning_effort, "medium");
      return { choices: [{ message: { content: "Участвовали 4 человека." } }] };
    },
  });
  assert.equal(result.text, "Участвовали 4 человека.");
  assert.equal(result.toolCalls, 1);
  assert.deepEqual(result.toolNames, ["count_people"]);
  assert.equal(modelCalls, 2);
});

test("agent allows a caller-selected per-model timeout without exceeding the deadline", async () => {
  let timeoutMs = null;
  const result = await runAgent({
    messages: [{ role: "user", content: "Research" }],
    maxModelRequestTimeoutMs: 35_000,
    deadlineAt: Date.now() + 50_000,
    modelRunner: async (_env, _input, options) => {
      timeoutMs = options.timeoutMs;
      return { choices: [{ message: { content: "Done." } }] };
    },
  });
  assert.equal(result.text, "Done.");
  assert.equal(timeoutMs, 35_000);
});

test("agent caps a caller-selected model timeout at the remaining deadline", async () => {
  let timeoutMs = null;
  await runAgent({
    messages: [{ role: "user", content: "Research" }],
    maxModelRequestTimeoutMs: 35_000,
    deadlineAt: Date.now() + 7_000,
    modelRunner: async (_env, _input, options) => {
      timeoutMs = options.timeoutMs;
      return { choices: [{ message: { content: "Done." } }] };
    },
  });
  assert.ok(timeoutMs > 0 && timeoutMs <= 7_000);
});

test("agent supports Responses-style function_call entries", () => {
  assert.deepEqual(extractAgentToolCalls({
    output: [{ type: "function_call", call_id: "c1", name: "lookup", arguments: "{\"id\":1}" }],
  }), [{ id: "c1", name: "lookup", arguments: "{\"id\":1}" }]);
});

test("invalid arguments are returned to the model as a tool error", async () => {
  let calls = 0;
  const result = await runAgent({
    messages: [{ role: "user", content: "Найди это" }],
    tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }],
    executeTool: async () => { throw new Error("Не хватает обязательного аргумента."); },
    modelRunner: async (_env, input) => {
      calls++;
      if (calls === 1) return toolCall("lookup", {});
      assert.ok(input.messages.some(item => item.role === "tool" && item.content.includes("Не хватает обязательного аргумента.")));
      return { choices: [{ message: { content: "Не смог найти, не хватает данных." } }] };
    },
  });
  assert.match(result.text, /не хватает данных/);
  assert.equal(result.toolCalls, 1);
});

test("agent fails closed when the model cannot produce a final answer in its budget", async () => {
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Research" }],
      tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }],
      executeTool: async () => ({ ok: true }),
      maxModelCalls: 2,
      maxToolCalls: 2,
      modelRunner: async () => toolCall("lookup", {}),
    }),
    /final answer within its execution budget/,
  );
});

test("maxToolCalls zero disables tools on the first model step", async () => {
  let executeCalls = 0;
  let seenToolChoice;
  const result = await runAgent({
    messages: [{ role: "user", content: "Answer without using tools." }],
    tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }],
    maxModelCalls: 2,
    maxToolCalls: 0,
    executeTool: async () => { executeCalls++; return { found: true }; },
    modelRunner: async (_env, input) => {
      seenToolChoice = input.tool_choice;
      return { choices: [{ message: { content: "No tool was used." } }] };
    },
  });
  assert.equal(seenToolChoice, "none");
  assert.equal(executeCalls, 0);
  assert.equal(result.toolCalls, 0);
  assert.equal(result.text, "No tool was used.");
});

test("final agent step keeps function-call history while disabling further tool calls", async () => {
  let calls = 0;
  const result = await runAgent({
    messages: [{ role: "user", content: "Сделай проверку" }],
    tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }],
    maxModelCalls: 2,
    maxToolCalls: 1,
    executeTool: async () => ({ found: true }),
    modelRunner: async (_env, input) => {
      calls++;
      if (calls === 1) return toolCall("lookup", {});
      assert.equal(input.tool_choice, "none");
      assert.equal(input.tools.length, 1);
      assert.ok(input.messages.some(item => item.role === "assistant" && item.tool_calls?.length));
      assert.ok(input.messages.some(item => item.role === "tool"));
      return { choices: [{ message: { content: "Проверка завершена." } }] };
    },
  });
  assert.equal(result.text, "Проверка завершена.");
  assert.equal(result.toolCalls, 1);
});

test("history research requires an evidence tool before a model answer", async () => {
  let calls = 0;
  const result = await runAgent({
    messages: [{ role: "user", content: "Кто начал обсуждение?" }],
    tools: [{ name: "search_messages", description: "Search sources", parameters: { type: "object", properties: {} } }],
    requireToolCallOnFirstStep: true,
    maxModelCalls: 3,
    maxToolCalls: 2,
    executeTool: async () => ({ messages: [{ message_id: "101", author: "@alice", text: "Я предлагаю обсудить космос." }] }),
    modelRunner: async (_env, input) => {
      calls++;
      if (calls === 1) {
        assert.equal(input.tool_choice, "auto");
        return toolCall("search_messages", {});
      }
      assert.ok(input.messages.some(item => item.role === "tool"));
      return { choices: [{ message: { content: "Обсуждение начала @alice; исходное сообщение 101." } }] };
    },
  });
  assert.equal(result.text, "Обсуждение начала @alice; исходное сообщение 101.");
  assert.equal(result.toolCalls, 1);
});

test("history research fails closed if the model ignores the required evidence tool", async () => {
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Сколько участников?" }],
      tools: [{ name: "count_people", description: "Count people", parameters: { type: "object", properties: {} } }],
      requireToolCallOnFirstStep: true,
      modelRunner: async (_env, input) => {
        assert.equal(input.tool_choice, "auto");
        return { choices: [{ message: { content: "Думаю, человек шесть." } }] };
      },
      executeTool: async () => ({ participant_count: 6 }),
    }),
    /could not obtain a successful evidence-tool result/,
  );
});

test("history research cannot answer after every evidence tool execution fails", async () => {
  let calls = 0;
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Кто начал тему?" }],
      tools: [{ name: "search_messages", description: "Search sources", parameters: { type: "object", properties: {} } }],
      requireToolCallOnFirstStep: true,
      maxModelCalls: 3,
      maxToolCalls: 2,
      executeTool: async () => { throw new Error("Источник временно недоступен."); },
      modelRunner: async (_env, input) => {
        calls++;
        if (calls === 1) return toolCall("search_messages", {});
        assert.ok(input.messages.some(item => item.role === "tool" && item.content.includes("Источник временно недоступен.")));
        return { choices: [{ message: { content: "Вероятно, начал @alice." } }] };
      },
    }),
    error => error.code === "AGENT_EVIDENCE_REQUIRED",
  );
  assert.equal(calls, 2);
});

test("agent continues a final answer when the provider reports finish_reason length", async () => {
  let calls = 0;
  const seenHistories = [];
  const result = await runAgent({
    messages: [{ role: "user", content: "Summarize with evidence" }],
    maxModelCalls: 3,
    modelRunner: async (_env, input) => {
      calls++;
      seenHistories.push(input.messages.map(message => ({ role: message.role, content: message.content })));
      if (calls === 1) {
        return { choices: [{ finish_reason: "length", message: { content: "Первая часть ответа без завершения" } }] };
      }
      return { choices: [{ finish_reason: "stop", message: { content: "Продолжение и полный вывод." } }] };
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.modelCalls, 2);
  assert.equal(result.text, ["Первая часть ответа без завершения", "Продолжение и полный вывод."].join(String.fromCharCode(10, 10)));
  assert.ok(seenHistories[1].some(message => message.role === "assistant" && message.content === "Первая часть ответа без завершения"));
  assert.ok(seenHistories[1].some(message => message.role === "user" && String(message.content).includes("Продолжи ответ")));
});

test("agent fails closed instead of returning a truncated final answer when no call budget remains", async () => {
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Summarize" }],
      maxModelCalls: 1,
      modelRunner: async () => ({
        choices: [{ finish_reason: "length", message: { content: "Incomplete answer" } }],
      }),
    }),
    error => error?.code === "AGENT_ANSWER_INCOMPLETE"
  );
});


test("agent failures preserve partial answer and execution progress for researcher takeover", async () => {
  let calls = 0;
  let caught = null;
  try {
    await runAgent({
      messages: [{ role: "user", content: "Исследуй и заверши отчёт." }],
      tools: [{ name: "lookup", description: "Look up evidence", parameters: { type: "object", properties: {} } }],
      executeTool: async () => ({ evidence: "source-101" }),
      maxModelCalls: 2,
      maxToolCalls: 1,
      modelRunner: async () => {
        calls++;
        if (calls === 1) return toolCall("lookup", {});
        return {
          choices: [{
            finish_reason: "length",
            message: { content: "Частичный финальный вывод исследователя." },
          }],
        };
      },
    });
  } catch (error) {
    caught = error;
  }

  assert.equal(calls, 2);
  assert.equal(caught?.code, "AGENT_ANSWER_INCOMPLETE");
  assert.equal(caught?.agentProgress?.partialAnswer, "Частичный финальный вывод исследователя.");
  assert.equal(caught?.agentProgress?.modelCallsAttempted, 2);
  assert.equal(caught?.agentProgress?.toolCallsExecuted, 1);
  assert.equal(caught?.agentProgress?.successfulToolCalls, 1);
  assert.deepEqual(caught?.agentProgress?.toolsUsed, ["lookup"]);
});

test("agent retries one transient provider 503 and keeps its original deadline", async () => {
  let calls = 0;
  const startedAt = Date.now();
  const result = await runAgent({
    messages: [{ role: "user", content: "Research" }],
    maxModelRetries: 1,
    maxModelRequestTimeoutMs: 35_000,
    deadlineAt: startedAt + 10_000,
    modelRunner: async (_env, _input, options) => {
      calls++;
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 10_000);
      if (calls === 1) {
        const error = new Error("Temporary provider outage");
        error.status = 503;
        throw error;
      }
      return { choices: [{ message: { content: "Recovered." } }] };
    },
  });
  assert.equal(result.text, "Recovered.");
  assert.equal(result.modelRetries, 1);
  assert.equal(calls, 2);
});

test("agent retries up to two transient provider failures when explicitly configured", async () => {
  let calls = 0;
  const result = await runAgent({
    messages: [{ role: "user", content: "Research" }],
    maxModelRetries: 2,
    maxModelRequestTimeoutMs: 35_000,
    deadlineAt: Date.now() + 10_000,
    modelRunner: async () => {
      calls++;
      if (calls < 3) {
        const error = new Error("Temporary provider outage");
        error.status = 503;
        throw error;
      }
      return { choices: [{ message: { content: "Recovered after two retries." } }] };
    },
  });
  assert.equal(result.text, "Recovered after two retries.");
  assert.equal(result.modelRetries, 2);
  assert.equal(calls, 3);
});


test("agent never retries an explicitly exhausted Gemini quota even when Retry-After is present", async () => {
  let calls = 0;
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Research" }],
      maxModelRetries: 2,
      deadlineAt: Date.now() + 10_000,
      modelRunner: async () => {
        calls++;
        const error = new Error("You exceeded your current quota.");
        error.status = 429;
        error.retryAfterMs = 1_000;
        error.quotaExhausted = true;
        throw error;
      },
    }),
    /exceeded your current quota/,
  );
  assert.equal(calls, 1);
});

test("agent does not retry authentication or malformed-request failures", async () => {
  for (const status of [400, 401, 403]) {
    let calls = 0;
    await assert.rejects(
      runAgent({
        messages: [{ role: "user", content: "Research" }],
        maxModelRetries: 1,
        deadlineAt: Date.now() + 10_000,
        modelRunner: async () => {
          calls++;
          const error = new Error("Permanent provider failure");
          error.status = status;
          throw error;
        },
      }),
      /Permanent provider failure/,
    );
    assert.equal(calls, 1);
  }
});

test("agent retries HTTP 429 only when the provider supplies Retry-After", async () => {
  let calls = 0;
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Research" }],
      maxModelRetries: 1,
      deadlineAt: Date.now() + 10_000,
      modelRunner: async () => {
        calls += 1;
        const error = new Error("Rate limited without retry guidance");
        error.status = 429;
        throw error;
      },
    }),
    /Rate limited without retry guidance/,
  );
  assert.equal(calls, 1);
});

test("agent does not retry a transient failure after its absolute deadline", async () => {
  let calls = 0;
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Research" }],
      maxModelRetries: 1,
      deadlineAt: Date.now() - 1,
      modelRunner: async () => {
        calls++;
        const error = new Error("Temporary provider outage");
        error.status = 503;
        throw error;
      },
    }),
    /Agent task deadline expired/,
  );
  assert.equal(calls, 0);
});



test("agent uses exponential backoff with jitter and honors provider Retry-After", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalRandom = Math.random;
  const delays = [];
  let calls = 0;
  globalThis.setTimeout = (callback, delay) => {
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  };
  Math.random = () => 0.5;
  try {
    const result = await runAgent({
      messages: [{ role: "user", content: "Research" }],
      maxModelRetries: 2,
      maxModelRequestTimeoutMs: 35_000,
      deadlineAt: Date.now() + 10_000,
      modelRunner: async () => {
        calls++;
        if (calls === 1 || calls === 2) {
          const error = new Error("Temporary provider outage");
          error.status = 503;
          if (calls === 1) error.retryAfterMs = 1_600;
          throw error;
        }
        return { choices: [{ message: { content: "Recovered after backoff." } }] };
      },
    });

    assert.equal(result.text, "Recovered after backoff.");
    assert.equal(result.modelRetries, 2);
    assert.equal(calls, 3);
    assert.deepEqual(delays, [1_600, 2_250]);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    Math.random = originalRandom;
  }
});

test("agent uses caller-configured retry backoff boundaries and jitter policy", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalRandom = Math.random;
  const delays = [];
  let calls = 0;
  globalThis.setTimeout = (callback, delay) => {
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  };
  Math.random = () => 0.99;
  try {
    const result = await runAgent({
      messages: [{ role: "user", content: "Research" }],
      maxModelRetries: 2,
      retryBaseDelayMs: 250,
      retryMaxDelayMs: 400,
      retryJitter: false,
      maxModelRequestTimeoutMs: 35_000,
      deadlineAt: Date.now() + 10_000,
      modelRunner: async () => {
        calls++;
        if (calls < 3) {
          const error = new Error("Temporary provider outage");
          error.status = 503;
          throw error;
        }
        return { choices: [{ message: { content: "Recovered with custom backoff." } }] };
      },
    });
    assert.equal(result.text, "Recovered with custom backoff.");
    assert.equal(result.modelRetries, 2);
    assert.equal(calls, 3);
    assert.deepEqual(delays, [250, 400]);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    Math.random = originalRandom;
  }
});

test("agent propagates client cancellation to Gemini and never retries an aborted request", async () => {
  const controller = new AbortController();
  let providerCalls = 0;
  let capturedSignal;
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Research" }],
      signal: controller.signal,
      maxModelRetries: 2,
      modelRunner: async (_env, _input, options) => {
        providerCalls += 1;
        capturedSignal = options.signal;
        controller.abort();
        const error = new Error("Cancelled provider request");
        error.status = 503;
        throw error;
      },
    }),
    error => error.code === "AGENT_REQUEST_ABORTED",
  );
  assert.equal(providerCalls, 1);
  assert.equal(capturedSignal, controller.signal);
});

test("agent closes its tool window when remaining time cannot cover the SQL statement timeout", async () => {
  const tools = [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }];
  const modelInputs = [];
  let executedTools = 0;
  const result = await runAgent({
    messages: [{ role: "user", content: "Find the archived sources." }],
    tools,
    maxModelCalls: 3,
    maxToolCalls: 2,
    deadlineAt: Date.now() + 5_000,
    minToolExecutionBudgetMs: 10_000,
    modelRunner: async (_env, input) => {
      modelInputs.push({ toolChoice: input.tool_choice });
      if (modelInputs.length === 1) return toolCall("lookup", {});
      return { choices: [{ message: { content: "Завершаю по уже полученным данным." } }] };
    },
    executeTool: async () => {
      executedTools += 1;
      return { found: true };
    },
  });

  assert.equal(executedTools, 0);
  assert.equal(modelInputs.length, 2);
  assert.equal(modelInputs[0].toolChoice, "auto");
  assert.equal(modelInputs[1].toolChoice, "none");
  assert.match(result.text, /Завершаю по уже полученным данным/);
});

test("agent refreshes its absolute deadline after an asynchronous beforeModelCall hook", async () => {
  let providerCalls = 0;
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Research" }],
      deadlineAt: Date.now() + 20,
      beforeModelCall: async () => {
        await new Promise(resolve => setTimeout(resolve, 35));
      },
      modelRunner: async () => {
        providerCalls += 1;
        return { choices: [{ message: { content: "Too late" } }] };
      },
    }),
    /Agent task deadline expired/,
  );
  assert.equal(providerCalls, 0, "the provider must not be called with a stale pre-hook timeout");
});

test("agent stops before executing another tool after the absolute deadline expires", async () => {
  const executed = [];
  const tools = ["first", "second"].map(name => ({
    name,
    description: name,
    parameters: { type: "object", properties: {} },
  }));
  await assert.rejects(
    runAgent({
      messages: [{ role: "user", content: "Run both tools" }],
      tools,
      maxModelCalls: 2,
      maxToolCalls: 2,
      deadlineAt: Date.now() + 50,
      modelRunner: async () => ({
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "one", type: "function", function: { name: "first", arguments: "{}" } },
              { id: "two", type: "function", function: { name: "second", arguments: "{}" } },
            ],
          },
        }],
      }),
      executeTool: async name => {
        executed.push(name);
        await new Promise(resolve => setTimeout(resolve, 70));
        return { ok: true };
      },
    }),
    /Agent task deadline expired/,
  );
  assert.deepEqual(executed, ["first"]);
});

test("agent skips a retry when backoff would leave less than one second in the deadline", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalRandom = Math.random;
  const delays = [];
  let calls = 0;
  globalThis.setTimeout = (callback, delay) => {
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  };
  Math.random = () => 0.5;
  try {
    await assert.rejects(
      runAgent({
        messages: [{ role: "user", content: "Research" }],
        maxModelRetries: 1,
        maxModelRequestTimeoutMs: 35_000,
        deadlineAt: Date.now() + 2_000,
        modelRunner: async () => {
          calls++;
          const error = new Error("Temporary provider outage");
          error.status = 503;
          throw error;
        },
      }),
      /Temporary provider outage/,
    );
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    Math.random = originalRandom;
  }
});


test("agent completes a long researcher report with a fifth continuation call", async () => {
  let calls = 0;
  const result = await runAgent({
    messages: [{ role: "user", content: "Собери полный отчёт по источникам." }],
    tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }],
    executeTool: async () => ({ found: true }),
    maxModelCalls: 5,
    maxToolCalls: 3,
    maxTokens: 1_600,
    modelRunner: async () => {
      calls++;
      if (calls < 4) return toolCall("lookup", {}, "lookup-" + calls);
      if (calls === 4) {
        return {
          choices: [{
            finish_reason: "length",
            message: { content: "Большая часть отчёта, оборванная лимитом." },
          }],
        };
      }
      return {
        choices: [{
          finish_reason: "stop",
          message: { content: "Завершение отчёта." },
        }],
      };
    },
  });

  assert.equal(calls, 5);
  assert.equal(result.modelCalls, 5);
  assert.equal(result.toolCalls, 3);
  assert.equal(result.text, "Большая часть отчёта, оборванная лимитом.\n\nЗавершение отчёта.");
});

test("agent honors the expanded 18-call ceiling and 6,400 output-token cap", async () => {
  let calls = 0;
  const perCallTokenCaps = [];
  const result = await runAgent({
    messages: [{ role: "user", content: "Подготовь подробный отчёт." }],
    maxModelCalls: 18,
    maxTokens: 6_400,
    modelRunner: async (_env, input) => {
      calls += 1;
      perCallTokenCaps.push(input.max_tokens);
      return {
        choices: [{
          finish_reason: calls < 18 ? "length" : "stop",
          message: { content: calls < 18 ? `Фрагмент ${calls}.` : "Отчёт завершён." },
        }],
      };
    },
  });

  assert.equal(calls, 18);
  assert.equal(result.modelCalls, 18);
  assert.equal(perCallTokenCaps.every(value => value === 6_400), true);
  assert.equal(result.text.split("\n\n").length, 18);
});
