import test from "node:test";
import assert from "node:assert/strict";
import {
  checkGeminiConnection,
  checkZaiConnection,
  extractModelText,
  extractUsageMetrics,
  formatAIProviderFailure,
  runChatModel,
} from "../src/ai-runtime.js";

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

function createTestDatabase() {
  const locks = new Set();
  const queueReservations = new Map();
  let queueSlotSequence = 0;

  const pool = {
    async connect() {
      const owned = new Set();
      let transactionOpen = false;
      return {
        async query(sql, params = []) {
          if (sql === "BEGIN") {
            transactionOpen = true;
            return { rows: [] };
          }
          if (sql.includes("pg_try_advisory_xact_lock")) {
            const key = String(params[0]);
            const acquired = !locks.has(key);
            if (acquired) {
              locks.add(key);
              owned.add(key);
            }
            return { rows: [{ acquired }] };
          }
          if (sql.includes("mib_gemini_request_queue_slots") && sql.includes("WITH candidate")) {
            for (let slot = 1; slot <= 5; slot++) {
              if (!queueReservations.has(slot)) {
                queueSlotSequence = slot;
                queueReservations.set(slot, String(params[0]));
                return { rows: [{ slot_id: slot }] };
              }
            }
            return { rows: [] };
          }
          if (sql.includes("mib_gemini_request_queue_slots") && sql.includes("SET reservation_token = NULL")) {
            const token = String(params[0]);
            for (const [slot, owner] of queueReservations) {
              if (owner === token) queueReservations.delete(slot);
            }
            return { rows: [] };
          }
          if (sql === "COMMIT") {
            transactionOpen = false;
            return { rows: [] };
          }
          if (sql === "ROLLBACK") {
            for (const key of owned) locks.delete(key);
            owned.clear();
            transactionOpen = false;
            return { rows: [] };
          }
          throw new Error("Unexpected test database query: " + sql);
        },
        release(destroy = false) {
          if (destroy) {
            for (const key of owned) locks.delete(key);
            owned.clear();
            transactionOpen = false;
          }
        },
      };
    },
    async query(sql, params = []) {
      const client = await pool.connect();
      try { return await client.query(sql, params); }
      finally { client.release(); }
    },
  };
  return { pool };
}test("extracts supported provider response shapes", () => {
  assert.equal(extractModelText("hello"), "hello");
  assert.equal(extractModelText({ response: "one" }), "one");
  assert.equal(extractModelText({ choices: [{ message: { content: "two" } }] }), "two");
  assert.equal(extractModelText({ result: { response: "three" } }), "three");
  assert.equal(extractModelText({ output: [{ type: "message", content: [{ type: "output_text", text: "four" }] }] }), "four");
  assert.equal(extractModelText({ output: [{ type: "reasoning", summary: [] }] }), null);
});

test("extracts provider token usage and cached-token metrics without storing prompt content", () => {
  assert.deepEqual(extractUsageMetrics({
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 60 },
    },
  }), { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 60 });

  assert.deepEqual(extractUsageMetrics({
    usageMetadata: {
      promptTokenCount: 200,
      candidatesTokenCount: 30,
      totalTokenCount: 230,
      cachedContentTokenCount: 150,
    },
  }), { inputTokens: 200, outputTokens: 30, totalTokens: 230, cachedInputTokens: 150 });

  assert.equal(extractUsageMetrics({ choices: [{ message: { content: "no usage" } }] }), null);
});


test("uses Gemini as the sole inference provider even when a Z.ai key is configured", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), authorization: init.headers.authorization });
    return jsonResponse({ choices: [{ message: { role: "assistant", content: "Gemini answer" } }] });
  };
  try {
    const env = { ZAI_API_KEY: "zai-test-key", GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase() };
    const input = {
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "search_public_web", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } } } }],
      tool_choice: "auto",
      max_tokens: 700,
    };
    const result = await runChatModel(env, input, { stage: "test" });
    assert.equal(result.choices[0].message.content, "Gemini answer");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    assert.equal(calls[0].body.model, "gemini-3.5-flash-lite");
    assert.equal(calls[0].body.tools[0].type, "function");
    assert.equal(calls[0].body.tools[0].function.name, "search_public_web");
    assert.equal(calls[0].body.tool_choice, "auto");
    assert.equal(calls[0].authorization, "Bearer gemini-test-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not call Z.ai or Cloudflare while Gemini is the v1 inference provider", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let cloudflareCalls = 0;
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    return jsonResponse({ choices: [{ message: { content: "Gemini answer" } }] });
  };
  try {
    const env = {
      ZAI_API_KEY: "zai-test-key",
      GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase(),
      AI: { run: async () => { cloudflareCalls++; throw new Error("Cloudflare must not be called"); } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.choices[0].message.content, "Gemini answer");
    assert.deepEqual(calls, ["https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"]);
    assert.equal(cloudflareCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports only Gemini failures to the Creator without exposing provider details publicly", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    return jsonResponse({ error: { message: "Invalid API key AIza123456789012345678901234567890", status: "UNAUTHENTICATED", code: 401 } }, 401);
  };
  try {
    let failure;
    try {
      await runChatModel({ ZAI_API_KEY: "zai-secret", GEMINI_API_KEY: "gemini-secret", GEMINI_GATE_DB: createTestDatabase() }, { messages: [] });
    } catch (error) { failure = error; }
    assert.ok(failure);
    assert.equal(failure.provider, "gemini");
    assert.deepEqual(calls, ["https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"]);
    const creatorText = formatAIProviderFailure(failure, { isCreator: true });
    const publicText = formatAIProviderFailure(failure);
    for (const reply of [creatorText, publicText]) {
      assert.doesNotMatch(reply, /Gemini|Z.ai|HTTP 401|UNAUTHENTICATED|AIza[0-9A-Za-z_-]+|zai-secret|gemini-secret/);
    }
    assert.match(creatorText, /Попробуй ещё раз/);
    assert.equal(creatorText, publicText);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("history analysis explicitly selects Gemini and respects the caller's request timeout", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), signal: init.signal });
    return jsonResponse({ choices: [{ message: { content: "Gemini only" } }] });
  };
  try {
    const result = await runChatModel(
      { ZAI_API_KEY: "unused-zai-key", GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase() },
      { messages: [{ role: "user", content: "Analyze history" }] },
      { provider: "gemini", timeoutMs: 4321, stage: "history_analysis" },
    );
    assert.equal(result.choices[0].message.content, "Gemini only");
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /generativelanguage/);
    assert.equal(calls[0].signal instanceof AbortSignal, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses Gemini directly when Z.ai is not configured", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return jsonResponse({ choices: [{ message: { content: "Gemini answer" } }] });
  };
  try {
    const result = await runChatModel({ GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase() }, {
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.4,
      reasoning_effort: "high",
    });
    assert.equal(result.choices[0].message.content, "Gemini answer");
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /generativelanguage/);
    assert.equal(calls[0].body.model, "gemini-3.5-flash-lite");
    assert.equal(calls[0].body.reasoning_effort, "medium");
    assert.equal("temperature" in calls[0].body, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});



test("does not start a Gemini request when the shared task budget is below the minimum", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonResponse({ choices: [{ message: { content: "must not run" } }] });
  };
  try {
    await assert.rejects(
      () => runChatModel(
        { GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase() },
        { messages: [{ role: "user", content: "budget exhausted" }] },
        { timeoutMs: 453, stage: "budget-preflight" },
      ),
      error => error.code === "GEMINI_REQUEST_BUDGET_EXHAUSTED",
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not sleep for a transient Gemini retry when too little budget would remain for another attempt", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonResponse({ error: { message: "temporary provider failure", status: "UNAVAILABLE", code: 503 } }, 503);
  };
  try {
    await assert.rejects(
      () => runChatModel(
        { GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase() },
        { messages: [{ role: "user", content: "retry budget" }] },
        { timeoutMs: 4500, stage: "retry-budget" },
      ),
      error => error.status === 503,
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not retry a Gemini network timeout", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  try {
    await assert.rejects(
      () => runChatModel(
        { GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase() },
        { messages: [{ role: "user", content: "network timeout" }] },
        { timeoutMs: 20_000, stage: "network-timeout" },
      ),
      error => error.name === "GeminiNetworkError" && error.networkDetails?.causeName === "TimeoutError",
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("retries a temporary Gemini 503 response once before succeeding", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return jsonResponse({ error: { message: "temporary provider failure", status: "UNAVAILABLE", code: 503 } }, 503);
    }
    return jsonResponse({ choices: [{ message: { content: "Recovered answer" } }] });
  };
  try {
    const result = await runChatModel(
      { GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase() },
      { messages: [{ role: "user", content: "retry test" }] },
    );
    assert.equal(result.choices[0].message.content, "Recovered answer");
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not use dormant Z.ai code when Gemini is not configured", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("Unexpected provider call"); };
  try {
    await assert.rejects(
      () => runChatModel({ ZAI_API_KEY: "zai-test-key" }, { messages: [] }),
      /Gemini API key is not configured/,
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("does not call any provider when neither credential is configured", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { calls++; throw new Error("Unexpected request"); };
  try {
    await assert.rejects(() => runChatModel({ AI: { run: async () => { calls++; } } }, {}), /Gemini API key is not configured/);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("flattens completed tool history before the sole Gemini provider call", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return jsonResponse({ choices: [{ message: { content: "Search summary" } }] });
  };
  try {
    const input = {
      messages: [
        { role: "system", content: "Answer using verified sources." },
        { role: "user", content: "Question" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "search_public_web", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "Verified search result." },
      ],
      tools: [{ name: "search_public_web", parameters: { type: "object" } }],
    };
    const result = await runChatModel({ ZAI_API_KEY: "unused-zai-key", GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase() }, input);
    assert.equal(result.choices[0].message.content, "Search summary");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    const body = calls[0].body;
    assert.equal("tools" in body, false);
    assert.equal("tool_choice" in body, false);
    assert.equal(body.messages.some(message => message.role === "tool"), false);
    assert.equal(body.messages.some(message => message.role === "assistant" && message.tool_calls), false);
    assert.match(body.messages.at(-1).content, /Verified search result/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("does not send protected outgoing-review content to either external provider", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("Unexpected external request"); };
  try {
    await assert.rejects(
      () => runChatModel({ ZAI_API_KEY: "zai-key", GEMINI_API_KEY: "gemini-key" }, {}, { allowFallback: false, stage: "outgoing-review" }),
      /External model calls are disabled/,
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("checks Z.ai live generation and reports provider status", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.headers.authorization, "Bearer zai-test-key");
    return jsonResponse({ choices: [{ message: { content: "OK" } }] });
  };
  try {
    const result = await checkZaiConnection({ ZAI_API_KEY: "zai-test-key" });
    assert.equal(result.ok, true);
    assert.equal(result.model, "glm-4.7-flash");
    assert.equal(result.generation.ok, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("checks Gemini API access and generation separately", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    assert.equal(init.headers.authorization, "Bearer gemini-test-key");
    if (String(url).endsWith("/models")) return jsonResponse({ data: [{ id: "gemini-3.5-flash-lite" }] });
    return jsonResponse({ choices: [{ message: { content: "OK" } }] });
  };
  try {
    const result = await checkGeminiConnection({ GEMINI_API_KEY: "gemini-test-key", GEMINI_GATE_DB: createTestDatabase() });
    assert.equal(result.ok, true);
    assert.equal(result.apiAccess.ok, true);
    assert.equal(result.generation.ok, true);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
