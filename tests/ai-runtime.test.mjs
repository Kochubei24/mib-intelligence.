import test from "node:test";
import assert from "node:assert/strict";
import { classifyWorkersAIFailure, extractModelText, formatWorkersAIFailure, getWorkersAIErrorCode, runChatModel } from "../src/ai-runtime.js";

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
  assert.equal(classifyWorkersAIFailure({ code: 3040, message: "Capacity temporarily exceeded" }), "capacity");
  assert.equal(classifyWorkersAIFailure({ message: "Request timeout (3007)" }), "timeout");
  assert.equal(classifyWorkersAIFailure({ status: 503, message: "Service unavailable" }), "provider_error");
  assert.equal(classifyWorkersAIFailure({ message: "invalid request" }), "unknown");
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