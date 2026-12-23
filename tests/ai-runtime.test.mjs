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

test("extracts supported provider response shapes", () => {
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


test("passes client cancellation to the Gemini fetch and reports an aborted request", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  let fetchSignal;
  globalThis.fetch = async (_url, init) => {
    fetchSignal = init.signal;
    return new Promise((_resolve, reject) => {
      fetchSignal.addEventListener("abort", () => {
        reject(fetchSignal.reason || new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  };
  try {
    const pending = runChatModel(
      { GEMINI_API_KEY: "gemini-test-key" },
      { messages: [{ role: "user", content: "hello" }] },
      { signal: controller.signal, timeoutMs: 5_000 },
    );
    await Promise.resolve();
    assert.ok(fetchSignal);
    controller.abort();
    await assert.rejects(
      pending,
      error => error.name === "GeminiNetworkError" && error.requestAborted === true,
    );
    assert.equal(fetchSignal.aborted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses Gemini as the sole inference provider even when a Z.ai key is configured", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), authorization: init.headers.authorization });
    return jsonResponse({ choices: [{ message: { role: "assistant", content: "Gemini answer" } }] });
  };
  try {
    const env = { ZAI_API_KEY: "zai-test-key", GEMINI_API_KEY: "gemini-test-key" };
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

test("uses the branch-configured Gemini model when supplied", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return jsonResponse({ choices: [{ message: { content: "Hydrogen answer" } }] });
  };
  try {
    const result = await runChatModel(
      { GEMINI_API_KEY: "gemini-test-key", GEMINI_MODEL: "gemini-4-hydrogen" },
      { messages: [{ role: "user", content: "hello" }] },
      { stage: "model-override-test" },
    );
    assert.equal(result.choices[0].message.content, "Hydrogen answer");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.model, "gemini-4-hydrogen");
    assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Agent Lab can select a Gemini model and configure provider-level retry delays", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const calls = [];
  const delays = [];
  globalThis.setTimeout = (callback, delay) => {
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    if (calls.length === 1) {
      return new Response(JSON.stringify({ error: { code: 503, message: "Temporary service unavailable" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    return jsonResponse({ choices: [{ message: { content: "Custom model recovered." } }] });
  };
  try {
    const result = await runChatModel(
      { GEMINI_API_KEY: "gemini-test-key" },
      { messages: [{ role: "user", content: "hello" }] },
      {
        stage: "lab-configurable-runtime-test",
        model: "gemini-4-hydrogen",
        timeoutMs: 5_000,
        retryDelaysMs: [250],
      },
    );
    assert.equal(result.choices[0].message.content, "Custom model recovered.");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.model, "gemini-4-hydrogen");
    assert.equal(calls[1].body.model, "gemini-4-hydrogen");
    assert.deepEqual(delays, [250]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("rejects malformed Gemini model override values", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("Unexpected provider call"); };
  try {
    await assert.rejects(
      () => runChatModel(
        { GEMINI_API_KEY: "gemini-test-key", GEMINI_MODEL: "openai/gpt-oss-120b" },
        { messages: [{ role: "user", content: "hello" }] },
      ),
      /valid Gemini model ID/,
    );
    assert.equal(calls, 0);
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
      GEMINI_API_KEY: "gemini-test-key",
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
      await runChatModel({ ZAI_API_KEY: "zai-secret", GEMINI_API_KEY: "gemini-secret" }, { messages: [] });
    } catch (error) { failure = error; }
    assert.ok(failure);
    assert.equal(failure.provider, "gemini");
    assert.deepEqual(calls, ["https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"]);
    const creatorText = formatAIProviderFailure(failure, { isCreator: true });
    assert.match(creatorText, /Gemini/);
    assert.match(creatorText, /HTTP 401/);
    assert.doesNotMatch(creatorText, /Z.ai|AIza[0-9A-Za-z_-]+|zai-secret|gemini-secret/);
    const publicText = formatAIProviderFailure(failure);
    assert.doesNotMatch(publicText, /Gemini|Z.ai|401|503|UNAUTHENTICATED/);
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
      { ZAI_API_KEY: "unused-zai-key", GEMINI_API_KEY: "gemini-test-key" },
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
    const result = await runChatModel({ GEMINI_API_KEY: "gemini-test-key" }, {
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.4,
    });
    assert.equal(result.choices[0].message.content, "Gemini answer");
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /generativelanguage/);
    assert.equal(calls[0].body.model, "gemini-3.5-flash-lite");
    assert.equal(calls[0].body.reasoning_effort, "low");
    assert.equal("temperature" in calls[0].body, false);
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
    const result = await runChatModel({ ZAI_API_KEY: "unused-zai-key", GEMINI_API_KEY: "gemini-test-key" }, input);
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
    const result = await checkGeminiConnection({ GEMINI_API_KEY: "gemini-test-key" });
    assert.equal(result.ok, true);
    assert.equal(result.apiAccess.ok, true);
    assert.equal(result.generation.ok, true);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});



test("marks Gemini RESOURCE_EXHAUSTED responses as permanent quota exhaustion", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: {
      code: 429,
      message: "You exceeded your current quota, please check your plan and billing details.",
      status: "RESOURCE_EXHAUSTED",
    },
  }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "1" },
  });
  try {
    await assert.rejects(
      runChatModel(
        { GEMINI_API_KEY: "gemini-test-key" },
        { messages: [{ role: "user", content: "hello" }] },
      ),
      error => error.status === 429 &&
        error.retryAfterMs === 1_000 &&
        error.quotaExhausted === true &&
        error.errorType === "RESOURCE_EXHAUSTED",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("preserves bounded sanitized Gemini 503 response details for creator diagnostics", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "AIzaSy123456789012345678901234567890";
  globalThis.fetch = async () => new Response(
    "upstream capacity exhausted; api_key=" + secret + " " + "x".repeat(400),
    {
      status: 503,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "retry-after": "2",
        "x-goog-request-id": "google-request-123",
        "x-cloud-trace-context": "trace-abc/123;o=1",
        "server-timing": "gfet4t7; dur=120",
      },
    },
  );
  try {
    let failure;
    try {
      await runChatModel(
        { GEMINI_API_KEY: "gemini-test-key" },
        { messages: [{ role: "user", content: "hello" }] },
        { stage: "503-diagnostics-test" },
      );
    } catch (error) {
      failure = error;
    }

    assert.ok(failure);
    assert.equal(failure.status, 503);
    assert.equal(failure.retryAfterMs, 2_000);
    assert.equal(failure.providerResponse.contentType, "text/plain; charset=utf-8");
    assert.equal(failure.providerResponse.retryAfter, "2");
    assert.equal(failure.providerResponse.requestId, "google-request-123");
    assert.equal(failure.providerResponse.traceId, "trace-abc/123;o=1");
    assert.match(failure.providerResponse.bodyExcerpt, /upstream capacity exhausted/);
    assert.doesNotMatch(failure.providerResponse.bodyExcerpt, /AIza|123456789012345678901234567890/);
    assert.ok(failure.providerResponse.bodyExcerpt.length <= 240);

    const diagnostic = formatAIProviderFailure(failure, { isCreator: true });
    assert.match(diagnostic, /HTTP 503/);
    assert.match(diagnostic, /Retry-After: 2/);
    assert.match(diagnostic, /google-request-123/);
    assert.doesNotMatch(diagnostic, /AIza|123456789012345678901234567890|gemini-test-key/);
    assert.doesNotMatch(formatAIProviderFailure(failure), /google-request-123|503/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("captures structured Gemini JSON error fields when the provider omits error.message", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", reason: "service overloaded" } }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
  try {
    let failure;
    try {
      await runChatModel(
        { GEMINI_API_KEY: "gemini-test-key" },
        { messages: [{ role: "user", content: "hello" }] },
        { stage: "503-structured-diagnostics-test" },
      );
    } catch (error) {
      failure = error;
    }

    assert.ok(failure);
    assert.equal(failure.providerCode, 503);
    assert.equal(failure.errorType, "UNAVAILABLE");
    assert.match(failure.providerResponse.bodyExcerpt, /status: UNAVAILABLE/);
    assert.match(failure.providerResponse.bodyExcerpt, /reason: service overloaded/);
    assert.match(formatAIProviderFailure(failure, { isCreator: true }), /service overloaded/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("extracts Gemini provider code and status from an array-wrapped 503 error", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify([{
      error: {
        code: 503,
        message: "This model is currently experiencing high demand.",
        status: "UNAVAILABLE",
      },
    }]),
    {
      status: 503,
      headers: { "content-type": "application/json; charset=UTF-8" },
    },
  );
  try {
    let failure;
    try {
      await runChatModel(
        { GEMINI_API_KEY: "gemini-test-key" },
        { messages: [{ role: "user", content: "hello" }] },
        { stage: "array-503-test" },
      );
    } catch (error) {
      failure = error;
    }

    assert.ok(failure);
    assert.equal(failure.status, 503);
    assert.equal(failure.providerCode, 503);
    assert.equal(failure.errorType, "UNAVAILABLE");
    assert.match(failure.message, /currently experiencing high demand/);
    assert.doesNotMatch(failure.message, /^\[\s*\{/);
    assert.match(formatAIProviderFailure(failure, { isCreator: true }), /код провайдера 503/);
    assert.match(formatAIProviderFailure(failure, { isCreator: true }), /UNAVAILABLE/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("Gemini runChatModel acquires and releases the shared dispatcher lease for each actual request", async () => {
  const originalFetch = globalThis.fetch;
  const events = [];
  const dispatcher = {
    async acquire(input) {
      events.push({ type: "acquire", stage: input.stage, deadlineAt: input.deadlineAt });
      return {
        id: "lease-1",
        queueWaitMs: 125,
        activeAtStart: 2,
        estimatedInputTokens: 40,
      };
    },
    async release(lease, details) {
      events.push({ type: "release", leaseId: lease.id, ...details });
    },
  };
  globalThis.fetch = async () => jsonResponse({
    choices: [{ message: { content: "ok" } }],
    usage: { prompt_tokens: 31, completion_tokens: 4, total_tokens: 35 },
  });
  try {
    const result = await runChatModel(
      { GEMINI_API_KEY: "gemini-test-key" },
      { messages: [{ role: "user", content: "hello" }] },
      {
        stage: "agent-lab-test",
        timeoutMs: 1234,
        deadlineAt: 99_000,
        dispatcher,
      },
    );
    assert.equal(result.choices[0].message.content, "ok");
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], {
      type: "acquire",
      stage: "agent-lab-test",
      deadlineAt: 99_000,
    });
    assert.equal(events[1].type, "release");
    assert.equal(events[1].leaseId, "lease-1");
    assert.equal(events[1].outcome, "completed");
    assert.equal(events[1].providerStatus, 200);
    assert.equal(events[1].inputTokens, 31);
    assert.ok(events[1].latencyMs >= 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini dispatcher records a provider 503 before rethrowing the provider error", async () => {
  const originalFetch = globalThis.fetch;
  let releaseDetails;
  const dispatcher = {
    async acquire() {
      return { id: "lease-503", queueWaitMs: 0, activeAtStart: 1, estimatedInputTokens: 10 };
    },
    async release(_lease, details) {
      releaseDetails = details;
    },
  };
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { message: "The model is temporarily overloaded", status: "UNAVAILABLE" },
  }), { status: 503, headers: { "content-type": "application/json" } });
  try {
    await assert.rejects(
      runChatModel(
        { GEMINI_API_KEY: "gemini-test-key" },
        { messages: [{ role: "user", content: "hello" }] },
        { dispatcher },
      ),
      error => error.status === 503,
    );
    assert.equal(releaseDetails.outcome, "failed");
    assert.equal(releaseDetails.providerStatus, 503);
    assert.ok(releaseDetails.latencyMs >= 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
