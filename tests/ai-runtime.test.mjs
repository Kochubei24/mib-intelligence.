import test from "node:test";
import assert from "node:assert/strict";
import { classifyWorkersAIFailure, extractModelText, formatWorkersAIFailure, getWorkersAIErrorCode, groqTpmRetryDelayMs, runChatModel } from "../src/ai-runtime.js";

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

test("classifies Groq rate limits, authentication, request and model errors", () => {
  assert.equal(classifyWorkersAIFailure({ provider: "groq", status: 429 }), "rate_limited");
  assert.equal(classifyWorkersAIFailure({ provider: "groq", status: 401 }), "provider_auth");
  assert.equal(classifyWorkersAIFailure({ provider: "groq", status: 403 }), "provider_auth");
  assert.equal(classifyWorkersAIFailure({ provider: "groq", status: 400 }), "bad_request");
  assert.equal(classifyWorkersAIFailure({ provider: "groq", status: 413 }), "bad_request");
  assert.equal(classifyWorkersAIFailure({ provider: "groq", status: 404 }), "model_unavailable");
  assert.equal(classifyWorkersAIFailure({ provider: "groq", status: 503 }), "provider_error");
  assert.equal(classifyWorkersAIFailure({ provider: "gemini", status: 429 }), "rate_limited");
  assert.equal(classifyWorkersAIFailure({ provider: "gemini", status: 401 }), "provider_auth");
  assert.equal(classifyWorkersAIFailure({ provider: "gemini", status: 400 }), "bad_request");
  assert.equal(classifyWorkersAIFailure({ provider: "gemini", status: 404 }), "model_unavailable");
  assert.equal(classifyWorkersAIFailure({ provider: "gemini", status: 503 }), "provider_error");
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

test("uses Groq GPT-OSS 120B when the Cloudflare account quota is exhausted", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ choices: [{ message: { content: "Groq answer" } }] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  try {
    const env = {
      GROQ_API_KEY: "test-groq-key",
      AI: { run: async () => { throw new Error("AiError: 4006: you have used up your daily free allocation of 10,000 neurons"); } },
    };
    const input = {
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "search_public_web", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } } } }],
      tool_choice: "auto",
      max_tokens: 500,
    };
    const result = await runChatModel(env, input);
    assert.equal(result.choices[0].message.content, "Groq answer");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.groq.com/openai/v1/chat/completions");
    assert.equal(calls[0].body.model, "openai/gpt-oss-120b");
    assert.equal(calls[0].body.tools[0].type, "function");
    assert.equal(calls[0].body.tools[0].function.name, "search_public_web");
    assert.equal(calls[0].init.headers.authorization, "Bearer test-groq-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not call Groq if Cloudflare fails and no Groq key is configured", async () => {
  const env = { AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } } };
  await assert.rejects(() => runChatModel(env, {}), /4006/);
});

test("uses Groq after both Cloudflare models fail transiently", async () => {
  const originalFetch = globalThis.fetch;
  const models = [];
  globalThis.fetch = async (_url, init) => new Response(JSON.stringify({
    choices: [{ message: { content: "Recovered by Groq" } }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const env = {
      GROQ_API_KEY: "test-key",
      AI: { run: async model => { models.push(model); throw Object.assign(new Error("Capacity temporarily exceeded"), { code: 3040 }); } },
    };
    const result = await runChatModel(env, {});
    assert.equal(result.choices[0].message.content, "Recovered by Groq");
    assert.deepEqual(models, ["@cf/openai/gpt-oss-120b", "@cf/openai/gpt-oss-20b"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("routes Cloudflare model error 8000 directly to Groq", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, init) => new Response(JSON.stringify({
    choices: [{ message: { content: "Recovered from model error 8000" } }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const env = {
      GROQ_API_KEY: "test-key",
      AI: { run: async model => { calls.push(model); throw new Error("AiError: 8000: model unavailable"); } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "Люблю тебя" }] });
    assert.equal(result.choices[0].message.content, "Recovered from model error 8000");
    assert.deepEqual(calls, ["@cf/openai/gpt-oss-120b"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("routes Workers AI input validation error 5006 directly to Groq", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: "Recovered from input error 5006" } }] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  try {
    const env = {
      GROQ_API_KEY: "test-key",
      AI: { run: async () => { throw Object.assign(new Error("AiError: 5006: Bad input"), { code: 5006, status: 400 }); } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "Which Archero 2 heroes do you know?" }] });
    assert.equal(result.choices[0].message.content, "Recovered from input error 5006");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, "openai/gpt-oss-120b");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports precise redacted Groq error diagnostics to the creator", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: {
      message: "Rate limit reached for model openai/gpt-oss-120b. Secret gsk_abcdefghijklmnopqrstuvwxyz",
      type: "requests",
      code: "rate_limit_exceeded",
    },
  }), { status: 429, headers: { "content-type": "application/json" } });
  try {
    const env = {
      GROQ_API_KEY: "test-secret-key",
      AI: { run: async () => { throw new Error("AiError: 8000: model unavailable"); } },
    };
    let failure;
    try {
      await runChatModel(env, { messages: [] });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure);
    assert.equal(failure.provider, "groq");
    assert.equal(failure.status, 429);
    assert.equal(failure.providerCode, "rate_limit_exceeded");
    assert.equal(classifyWorkersAIFailure(failure), "rate_limited");
    const creatorMessage = formatWorkersAIFailure(failure, { isCreator: true });
    assert.match(creatorMessage, /провайдер groq/);
    assert.match(creatorMessage, /HTTP 429/);
    assert.match(creatorMessage, /rate_limit_exceeded/);
    assert.match(creatorMessage, /лимит достигнут|Rate limit reached/i);
    assert.doesNotMatch(creatorMessage, /gsk_[A-Za-z0-9_-]+/);
    assert.doesNotMatch(creatorMessage, /test-secret-key/);
    assert.match(formatWorkersAIFailure(failure), /ограничил частоту запросов/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("retries Groq TPM throttling once after the provider retry hint", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async () => {
    calls.push(Date.now());
    if (calls.length === 1) {
      return new Response(JSON.stringify({
        error: {
          message: "Rate limit reached on tokens per minute (TPM). Please try again in 0.01s.",
          type: "tokens",
          code: "rate_limit_exceeded",
        },
      }), { status: 429, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Recovered after TPM window" } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const env = {
      GROQ_API_KEY: "test-key",
      AI: { run: async () => { throw new Error("AiError: 8000: model unavailable"); } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.choices[0].message.content, "Recovered after TPM window");
    assert.equal(calls.length, 2);
    assert.ok(calls[1] - calls[0] >= 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("accepts realistic Groq TPM retry windows up to 60 seconds", () => {
  assert.equal(groqTpmRetryDelayMs("tokens per minute (TPM). Please try again in 24.0675s."), 24318);
  assert.equal(groqTpmRetryDelayMs("tokens per minute (TPM). Please try again in 45.8025s."), 46053);
  assert.equal(groqTpmRetryDelayMs("tokens per minute (TPM). Please try again in 61s."), null);
  assert.equal(groqTpmRetryDelayMs("Rate limit reached for requests per minute (RPM)."), null);
});

test("does not retry Groq request-per-minute limits without a TPM retry hint", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({
      error: { message: "Rate limit reached for requests per minute (RPM)", type: "requests", code: "rate_limit_exceeded" },
    }), { status: 429, headers: { "content-type": "application/json" } });
  };
  try {
    const env = {
      GROQ_API_KEY: "test-key",
      AI: { run: async () => { throw new Error("AiError: 8000: model unavailable"); } },
    };
    await assert.rejects(() => runChatModel(env, {}), /Rate limit reached for requests per minute/);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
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
      GROQ_API_KEY: "test-groq-key",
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

test("uses Gemini after both Cloudflare models fail transiently", async () => {
  const originalFetch = globalThis.fetch;
  const models = [];
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: "Recovered by Gemini" } }],
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const env = {
      GEMINI_API_KEY: "test-key",
      GROQ_API_KEY: "test-groq-key",
      AI: { run: async model => { models.push(model); throw Object.assign(new Error("Capacity temporarily exceeded"), { code: 3040 }); } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.choices[0].message.content, "Recovered by Gemini");
    assert.deepEqual(models, ["@cf/openai/gpt-oss-120b", "@cf/openai/gpt-oss-20b"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("continues from Gemini to Groq when Gemini is unavailable", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async url => {
    urls.push(String(url));
    if (String(url).includes("generativelanguage.googleapis.com")) {
      return new Response(JSON.stringify({ error: { message: "Gemini overloaded" } }), { status: 503, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "Recovered by Groq" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const env = {
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
      AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } },
    };
    const result = await runChatModel(env, { messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.choices[0].message.content, "Recovered by Groq");
    assert.deepEqual(urls, [
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      "https://api.groq.com/openai/v1/chat/completions",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not use Gemini or Groq for the protected outgoing review stage", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("Unexpected external request"); };
  try {
    const env = {
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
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
      AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } },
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


test("flattens completed tool history before external provider fallbacks", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    if (String(url).includes("generativelanguage.googleapis.com")) {
      return new Response(JSON.stringify({ error: { message: "Gemini unavailable" } }), {
        status: 503, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "There are the search results." } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const env = {
      GEMINI_API_KEY: "test-gemini-key",
      GROQ_API_KEY: "test-groq-key",
      AI: { run: async () => { throw new Error("AiError: 4006: daily free allocation used"); } },
    };
    const input = {
      messages: [
        { role: "system", content: "Answer using verified sources." },
        { role: "user", content: "How many levels can heroes reach?" },
        { role: "assistant", content: null, tool_calls: [{
          id: "call_search_1", type: "function",
          function: { name: "search_public_web", arguments: "{\\"query\\":\\"Archero 2 hero max level\\"}" },
        }] },
        { role: "tool", tool_call_id: "call_search_1", content: "Search result: hero level cap is described here." },
      ],
      max_tokens: 800,
      temperature: 0.2,
    };
    const result = await runChatModel(env, input);
    assert.equal(result.choices[0].message.content, "There are the search results.");
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal("tools" in call.body, false);
      assert.equal("tool_choice" in call.body, false);
      assert.equal(call.body.messages.some(message => message.role === "tool"), false);
      assert.equal(call.body.messages.some(message => message.role === "assistant" && message.tool_calls), false);
      assert.match(call.body.messages.at(-1).content, /Search result: hero level cap/);
      assert.match(call.body.messages.at(-1).content, /Не пытайся повторно вызывать инструменты/);
    }
    assert.match(calls[0].url, /generativelanguage/);
    assert.match(calls[1].url, /api.groq.com/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("keeps provider-specific bad-request diagnostics without duplicate object keys", () => {
  assert.match(formatWorkersAIFailure(Object.assign(new Error("tool format rejected"), {
    provider: "groq", status: 400,
  })), /Резервный сервис отклонил формат/);
  assert.match(formatWorkersAIFailure(Object.assign(new Error("bad input"), {
    code: 5006,
  })), /Основная модель отклонила формат/);
});
