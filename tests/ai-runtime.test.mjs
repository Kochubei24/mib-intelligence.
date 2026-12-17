import test from "node:test";
import assert from "node:assert/strict";
import { checkGeminiConnection, classifyWorkersAIFailure, extractModelText, formatWorkersAIFailure, getWorkersAIErrorCode, runChatModel } from "../src/ai-runtime.js";

test("normalizes supported model response shapes", () => {
  assert.equal(extractModelText("hello"), "hello");
  assert.equal(extractModelText({ response: "one" }), "one");
  assert.equal(extractModelText({ choices: [{ message: { content: "two" } }] }), "two");
  assert.equal(extractModelText({ result: { response: "three" } }), "three");
  assert.equal(extractModelText({ output: [{ type: "message", content: [{ type: "output_text", text: "four" }] }] }), "four");
  assert.equal(extractModelText({ output: [{ type: "reasoning", summary: [] }] }), null);
});

test("classifies quota, capacity, timeout and provider errors separately", () => {
  assert.equal(classifyWorkersAIFailure({ message: "AiError: 3036: daily allocation used" }), "daily_quota");
  assert.equal(classifyWorkersAIFailure({ message: "AiError: 4006: daily free allocation used" }), "daily_quota");
  assert.equal(classifyWorkersAIFailure({ code: 3040, message: "Capacity temporarily exceeded" }), "capacity");
  assert.equal(classifyWorkersAIFailure({ message: "Request timeout (3007)" }), "timeout");
  assert.equal(classifyWorkersAIFailure({ status: 503, message: "Service unavailable" }), "provider_error");
  assert.equal(classifyWorkersAIFailure({ message: "invalid request" }), "unknown");
  assert.equal(classifyWorkersAIFailure({ message: "AiError: 8000: model no longer available" }), "model_unavailable");
  assert.equal(classifyWorkersAIFailure({ message: "AiError: 5006: Bad input" }), "bad_request");
  assert.equal(getWorkersAIErrorCode({ cause: { message: "AiError: 3040: busy" } }), 3040);
});

test("passes arbitrary inputs unchanged to the primary model", async () => {
  const input = { messages: [{ role: "user", content: "an unanticipated prompt" }], max_tokens: 700 };
  const calls = [];
  const env = { AI: { run: async (model, request) => { calls.push([model, request]); return { response: "ok" }; } } };
  const result = await runChatModel(env, input, { stage: "test" });
  assert.equal(result.response, "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "@cf/openai/gpt-oss-120b");
  assert.equal(calls[0][1], input);
});

test("falls back to a smaller model on transient capacity failure", async () => {
  const calls = [];
  const env = { AI: { run: async model => { calls.push(model); if (model.endsWith("120b")) throw Object.assign(new Error("Capacity temporarily exceeded"), { code: 3040 }); return { response: "fallback answer" }; } } };
  const result = await runChatModel(env, { messages: [] }, { stage: "conversation" });
  assert.equal(result.response, "fallback answer");
  assert.deepEqual(calls, ["@cf/openai/gpt-oss-120b", "@cf/openai/gpt-oss-20b"]);
});

test("does not waste a fallback request when daily free allocation is exhausted", async () => {
  const calls = [];
  const env = { AI: { run: async model => { calls.push(model); throw new Error("AiError: 3036: daily free allocation used"); } } };
  await assert.rejects(() => runChatModel(env, { messages: [] }), /3036/);
  assert.deepEqual(calls, ["@cf/openai/gpt-oss-120b"]);
  assert.match(formatWorkersAIFailure(new Error("AiError: 3036: daily free allocation used")), /исчерпан бесплатный лимит/);
});

test("shows both Gemini and Cloudflare failures to the creator without exposing them to ordinary users", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { message: "Invalid API key AIza123456789012345678901234567890", status: "UNAUTHENTICATED", code: 401 },
  }), { status: 401, headers: { "content-type": "application/json" } });
  try {
    const env = {
      GEMINI_API_KEY: "test-secret",
      AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } },
    };
    let failure;
    try { await runChatModel(env, { messages: [] }); } catch (error) { failure = error; }
    assert.ok(failure);
    assert.equal(classifyWorkersAIFailure(failure), "daily_quota");
    const creatorText = formatWorkersAIFailure(failure, { isCreator: true });
    assert.match(creatorText, /daily_quota, код 4006/);
    assert.match(creatorText, /Gemini: provider_auth \(GeminiInferenceError\), HTTP 401/);
    assert.match(creatorText, /UNAUTHENTICATED/);
    assert.doesNotMatch(creatorText, /AIza[0-9A-Za-z_-]+/);
    assert.doesNotMatch(creatorText, /test-secret/);
    const publicText = formatWorkersAIFailure(failure);
    assert.match(publicText, /исчерпан бесплатный лимит/);
    assert.doesNotMatch(publicText, /Gemini|4006|401|UNAUTHENTICATED/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("gives the creator diagnostics and ordinary users a clear explanation", () => {
  const error = Object.assign(new Error("Capacity temporarily exceeded"), { code: 3040 });
  assert.match(formatWorkersAIFailure(error), /перегружены/);
  assert.match(formatWorkersAIFailure(error, { isCreator: true }), /capacity, код 3040/);
});

test("falls back for transient provider errors but not plan restrictions", async () => {
  for (const error of [Object.assign(new Error("temporary provider error"), { status: 502 }), new Error("Request timeout (3007)")]) {
    const calls = [];
    const env = { AI: { run: async model => { calls.push(model); if (model.endsWith("120b")) throw error; return { response: "recovered" }; } } };
    assert.equal((await runChatModel(env, {})).response, "recovered");
    assert.equal(calls.length, 2);
  }
  const calls = [];
  const env = { AI: { run: async model => { calls.push(model); throw new Error("Model requires Workers Paid plan (5035)"); } } };
  await assert.rejects(() => runChatModel(env, {}), /5035/);
  assert.equal(calls.length, 1);
});

test("does not call an external provider if Gemini is not configured", async () => {
  const env = { AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } } };
  await assert.rejects(() => runChatModel(env, {}), /4006/);
});

test("uses Gemini after Cloudflare daily quota is exhausted and preserves OpenAI tool calling", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "Gemini answer" } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const env = {
      GEMINI_API_KEY: "test-gemini-key",
      AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } },
    };
    const input = {
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "search_public_web", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } } } }],
      tool_choice: "auto",
      max_tokens: 700,
      temperature: 0.4,
    };
    const result = await runChatModel(env, input, { stage: "test" });
    assert.equal(result.choices[0].message.content, "Gemini answer");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    assert.equal(calls[0].body.model, "gemini-3.8-flash");
    assert.equal(calls[0].body.tools[0].type, "function");
    assert.equal(calls[0].body.tools[0].function.name, "search_public_web");
    assert.equal(calls[0].body.tool_choice, "auto");
    assert.equal(calls[0].body.max_tokens, 700);
    assert.equal("temperature" in calls[0].body, false);
    assert.equal(calls[0].init.headers.authorization, "Bearer test-gemini-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses Gemini as the primary model without calling Cloudflare", async () => {
  const originalFetch = globalThis.fetch;
  const models = [];
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: "Recovered by Gemini" } }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const env = {
      GEMINI_API_KEY: "test-key",
      AI: { run: async model => { models.push(model); throw Object.assign(new Error("Capacity temporarily exceeded"), { code: 3040 }); } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.choices[0].message.content, "Recovered by Gemini");
    assert.deepEqual(models, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("falls back to Cloudflare when the primary Gemini request fails", async () => {
  const originalFetch = globalThis.fetch;
  let cloudflareCalls = 0;
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { message: "Gemini overloaded" },
  }), { status: 503, headers: { "content-type": "application/json" } });
  try {
    const env = {
      GEMINI_API_KEY: "test-gemini-key",
      AI: { run: async model => {
        cloudflareCalls++;
        assert.equal(model, "@cf/openai/gpt-oss-120b");
        return { response: "Recovered by Cloudflare" };
      } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.response, "Recovered by Cloudflare");
    assert.equal(cloudflareCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("falls back to Cloudflare when the Gemini request times out", async () => {
  const originalFetch = globalThis.fetch;
  let cloudflareCalls = 0;
  globalThis.fetch = async (_url, init) => {
    assert.ok(init.signal, "Gemini request must have an abort signal");
    assert.equal(typeof init.signal.aborted, "boolean");
    throw new DOMException("The operation was aborted", "AbortError");
  };
  try {
    const env = {
      GEMINI_API_KEY: "test-gemini-key",
      AI: { run: async () => {
        cloudflareCalls++;
        return { response: "Recovered after Gemini timeout" };
      } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.response, "Recovered after Gemini timeout");
    assert.equal(cloudflareCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("returns the Gemini failure when the only external fallback is unavailable", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async url => {
    urls.push(String(url));
    return new Response(JSON.stringify({ error: { message: "Gemini overloaded" } }), { status: 503, headers: { "content-type": "application/json" } });
  };
  try {
    const env = {
      GEMINI_API_KEY: "test-gemini-key",
      AI: undefined,
    };
    await assert.rejects(() => runChatModel(env, { messages: [{ role: "user", content: "hello" }] }), /Gemini overloaded/);
    assert.deepEqual(urls, ["https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not use Gemini for the protected outgoing review stage", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("Unexpected external request"); };
  try {
    const env = {
      GEMINI_API_KEY: "test-gemini-key",
      AI: { run: async () => { throw new Error("review unavailable"); } },
    };
    await assert.rejects(() => runChatModel(env, {}, { allowFallback: false, stage: "outgoing-review" }), /review unavailable/);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports redacted Gemini provider diagnostics", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { message: "Invalid API key AIza123456789012345678901234567890", status: "UNAUTHENTICATED", code: 401 },
  }), { status: 401, headers: { "content-type": "application/json" } });
  try {
    const env = {
      GEMINI_API_KEY: "test-secret",
      AI: undefined,
    };
    let failure;
    try { await runChatModel(env, {}); } catch (error) { failure = error; }
    assert.ok(failure);
    assert.equal(failure.provider, "gemini");
    assert.equal(failure.status, 401);
    assert.equal(classifyWorkersAIFailure(failure), "provider_auth");
    const diagnostic = formatWorkersAIFailure(failure, { isCreator: true });
    assert.match(diagnostic, /провайдер gemini/);
    assert.match(diagnostic, /HTTP 401/);
    assert.doesNotMatch(diagnostic, /AIza[0-9A-Za-z_-]+/);
    assert.doesNotMatch(diagnostic, /test-secret/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("flattens completed tool history before the Gemini fallback", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "There are the search results." } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const env = {
      GEMINI_API_KEY: "test-gemini-key",
      AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } },
    };
    const input = {
      messages: [
        { role: "system", content: "Answer using verified sources." },
        { role: "user", content: "How many levels can heroes reach?" },
        { role: "assistant", content: null, tool_calls: [{
          id: "call_search_1", type: "function",
          function: { name: "search_public_web", arguments: '{"query":"Archero 2 hero max level"}' },
        }] },
        { role: "tool", tool_call_id: "call_search_1", content: "Search result: hero level cap is described here." },
      ],
      max_tokens: 800,
      temperature: 0.2,
    };
    const result = await runChatModel(env, input);
    assert.equal(result.choices[0].message.content, "There are the search results.");
    assert.equal(calls.length, 1);
    for (const call of calls) {
      assert.equal("tools" in call.body, false);
      assert.equal("tool_choice" in call.body, false);
      assert.equal(call.body.messages.some(message => message.role === "tool"), false);
      assert.equal(call.body.messages.some(message => message.role === "assistant" && message.tool_calls), false);
      assert.match(call.body.messages.at(-1).content, /Search result: hero level cap/);
      assert.match(call.body.messages.at(-1).content, /Не пытайся повторно вызывать инструменты/);
    }
    assert.match(calls[0].url, /generativelanguage/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("keeps provider-specific bad-request diagnostics without duplicate object keys", () => {
  assert.match(formatWorkersAIFailure(Object.assign(new Error("tool format rejected"), {
    provider: "gemini", status: 400,
  })), /Основная модель Gemini отклонила формат/);
  assert.match(formatWorkersAIFailure(Object.assign(new Error("bad input"), {
    code: 5006,
  })), /Основная модель отклонила формат/);
});


test("preserves the underlying Gemini network failure and request duration in creator diagnostics", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const cause = new TypeError("fetch failed: connection reset AIza123456789012345678901234567890");
    throw cause;
  };
  try {
    const env = {
      GEMINI_API_KEY: "test-secret",
      AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } },
    };
    let failure;
    try { await runChatModel(env, { messages: [] }); } catch (error) { failure = error; }
    assert.ok(failure);
    assert.equal(classifyWorkersAIFailure(failure), "daily_quota");
    const diagnostic = formatWorkersAIFailure(failure, { isCreator: true });
    assert.match(diagnostic, /Gemini: unknown/);
    assert.match(diagnostic, /GeminiNetworkError/);
    assert.match(diagnostic, /сеть: TypeError/);
    assert.match(diagnostic, /\d+ мс/);
    assert.match(diagnostic, /причина: fetch failed: connection reset/);
    assert.doesNotMatch(diagnostic, /AIza[0-9A-Za-z_-]+/);
    assert.doesNotMatch(diagnostic, /test-secret/);
    const publicText = formatWorkersAIFailure(failure);
    assert.doesNotMatch(publicText, /Gemini|TypeError|connection reset|4006/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("records the duration of a Gemini HTTP failure", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { message: "temporary outage", status: "UNAVAILABLE" },
  }), { status: 503, headers: { "content-type": "application/json" } });
  try {
    const env = { GEMINI_API_KEY: "test-key", AI: undefined };
    let failure;
    try { await runChatModel(env, {}); } catch (error) { failure = error; }
    assert.ok(failure);
    const diagnostic = formatWorkersAIFailure(failure, { isCreator: true });
    assert.match(diagnostic, /длительность запроса: \d+ мс/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("checks Gemini API access and model generation as separate stages", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options.method, authorization: options.headers.authorization });
    assert.equal(options.headers.authorization, "Bearer private-test-key");
    if (String(url).endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gemini-3.8-flash" }] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  try {
    const result = await checkGeminiConnection({ GEMINI_API_KEY: "private-test-key" });
    assert.equal(result.ok, true);
    assert.equal(result.configured, true);
    assert.equal(result.model, "gemini-3.8-flash");
    assert.deepEqual({ ok: result.apiAccess.ok, status: result.apiAccess.status }, { ok: true, status: 200 });
    assert.deepEqual({ ok: result.generation.ok, status: result.generation.status }, { ok: true, status: 200 });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith("/models"));
    assert.equal(calls[0].method, "GET");
    assert.ok(calls[1].url.endsWith("/chat/completions"));
    assert.equal(calls[1].method, "POST");
    assert.doesNotMatch(JSON.stringify(result), /private-test-key/);
  } finally { globalThis.fetch = originalFetch; }
});

test("reports Gemini API key or API-access failure separately and skips generation", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ error: { message: "API key not valid", status: "UNAUTHENTICATED", code: 401 } }), {
      status: 401, headers: { "content-type": "application/json" },
    });
  };
  try {
    const result = await checkGeminiConnection({ GEMINI_API_KEY: "private-test-key" });
    assert.equal(result.ok, false);
    assert.equal(result.apiAccess.ok, false);
    assert.equal(result.apiAccess.status, 401);
    assert.equal(result.apiAccess.failure, "provider_auth");
    assert.equal(result.generation.skipped, true);
    assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(result), /private-test-key/);
  } finally { globalThis.fetch = originalFetch; }
});

test("reports Gemini generation timeout after successful API access", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (String(url).endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gemini-3.8-flash" }] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  try {
    const result = await checkGeminiConnection({ GEMINI_API_KEY: "private-test-key" });
    assert.equal(result.ok, false);
    assert.equal(result.apiAccess.ok, true);
    assert.equal(result.apiAccess.status, 200);
    assert.equal(result.generation.ok, false);
    assert.equal(result.generation.name, "GeminiNetworkError");
    assert.equal(result.generation.networkDetails.causeName, "TimeoutError");
    assert.match(result.generation.networkDetails.causeMessage, /aborted due to timeout/);
    assert.equal(calls.length, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test("reports missing Gemini credential without making a network request", async () => {
  const result = await checkGeminiConnection({});
  assert.deepEqual(result, { ok: false, configured: false, message: "GEMINI_API_KEY отсутствует в окружении Worker." });
});


test("uses Z.ai GLM-4.7-Flash as the primary provider and preserves tool calling", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "Z.ai answer" } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const env = {
      ZAI_API_KEY: "test-zai-key",
      GEMINI_API_KEY: "test-gemini-key",
      AI: { run: async () => { throw new Error("Cloudflare must not be called"); } },
    };
    const input = {
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "search_public_web", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } } } }],
      tool_choice: "auto",
      max_tokens: 700,
    };
    const result = await runChatModel(env, input, { stage: "test" });
    assert.equal(result.choices[0].message.content, "Z.ai answer");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.z.ai/api/paas/v4/chat/completions");
    assert.equal(calls[0].body.model, "glm-4.7-flash");
    assert.equal(calls[0].body.tools[0].function.name, "search_public_web");
    assert.equal(calls[0].body.tool_choice, "auto");
    assert.equal(calls[0].init.headers.authorization, "Bearer test-zai-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("falls back from Z.ai to Gemini when Z.ai generation fails", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes("api.z.ai")) {
      return new Response(JSON.stringify({ error: { message: "Z.ai temporarily unavailable" } }), {
        status: 503, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Gemini fallback answer" } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const env = {
      ZAI_API_KEY: "test-zai-key",
      GEMINI_API_KEY: "test-gemini-key",
      AI: { run: async () => { throw new Error("Cloudflare must not be called"); } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.choices[0].message.content, "Gemini fallback answer");
    assert.equal(urls.length, 2);
    assert.match(urls[0], /api\.z\.ai/);
    assert.match(urls[1], /generativelanguage/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("falls back to Cloudflare after Z.ai and Gemini failures and preserves both diagnostics", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => new Response(JSON.stringify({
    error: { message: String(url).includes("api.z.ai") ? "Z.ai unavailable" : "Gemini unavailable" },
  }), { status: 503, headers: { "content-type": "application/json" } });
  try {
    const env = {
      ZAI_API_KEY: "test-zai-key",
      GEMINI_API_KEY: "test-gemini-key",
      AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } },
    };
    let failure;
    try { await runChatModel(env, { messages: [] }); } catch (error) { failure = error; }
    assert.ok(failure);
    const diagnostic = formatWorkersAIFailure(failure, { isCreator: true });
    assert.match(diagnostic, /Z\.ai: provider_error \(ZaiInferenceError\), HTTP 503/);
    assert.match(diagnostic, /Gemini: provider_error \(GeminiInferenceError\), HTTP 503/);
    assert.doesNotMatch(diagnostic, /test-zai-key|test-gemini-key/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("checks live Z.ai generation and reports missing credentials", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://api.z.ai/api/paas/v4/chat/completions");
    assert.equal(init.headers.authorization, "Bearer private-zai-key");
    const body = JSON.parse(init.body);
    assert.equal(body.model, "glm-4.7-flash");
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "OK" } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const { checkZaiConnection } = await import("../src/ai-runtime.js");
    const result = await checkZaiConnection({ ZAI_API_KEY: "private-zai-key" });
    assert.equal(result.ok, true);
    assert.equal(result.configured, true);
    assert.equal(result.model, "glm-4.7-flash");
    assert.equal(result.generation.ok, true);
    assert.equal(result.generation.status, 200);
    assert.doesNotMatch(JSON.stringify(result), /private-zai-key/);
    const missing = await checkZaiConnection({});
    assert.equal(missing.configured, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
