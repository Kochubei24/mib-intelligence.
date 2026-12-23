import test from "node:test";
import assert from "node:assert/strict";
import {
  GEMINI_DISPATCHER_DEFAULTS,
  createGeminiRequestDispatcher,
  evaluateGeminiDispatch,
} from "../src/gemini-dispatcher.js";

class MemorySharedStorage {
  constructor(now) {
    this.now = now;
    this.rows = new Map();
    this.tail = Promise.resolve();
    this.dailyStartAtMs = 0;
    this.dailyResetAtMs = 86_400_000;
  }

  async withLock(callback) {
    const previous = this.tail;
    let unlock;
    this.tail = new Promise(resolve => { unlock = resolve; });
    await previous;
    try {
      return await callback();
    } finally {
      unlock();
    }
  }

  async enqueue(request) {
    this.rows.set(request.id, {
      ...request,
      status: "queued",
      requestedAt: this.now(),
      startedAt: null,
      leaseExpiresAt: null,
    });
  }

  async tryStart({ id, limits, leaseDurationMs, pollIntervalMs }) {
    return this.withLock(async () => {
      const nowMs = this.now();
      for (const row of this.rows.values()) {
        if (row.status === "active" && row.leaseExpiresAt <= nowMs) {
          row.status = "abandoned";
        }
      }

      const queued = [...this.rows.values()]
        .filter(row => row.status === "queued")
        .sort((a, b) => a.requestedAt - b.requestedAt || a.id.localeCompare(b.id));
      if (!queued.length || queued[0].id !== id) {
        return { acquired: false, retryAfterMs: pollIntervalMs };
      }
      const row = this.rows.get(id);
      const started = [...this.rows.values()].filter(item => item.startedAt != null);
      const startsLastMinute = started
        .filter(item => item.startedAt >= nowMs - 60_000)
        .sort((a, b) => a.startedAt - b.startedAt)
        .map(item => ({
          startedAtMs: item.startedAt,
          inputTokens: item.actualInputTokens ?? item.estimatedInputTokens,
        }));
      const snapshot = {
        activeCount: [...this.rows.values()].filter(item =>
          item.status === "active" && item.leaseExpiresAt > nowMs
        ).length,
        startsTodayCount: started.filter(item => item.startedAt >= this.dailyStartAtMs).length,
        lastStartedAtMs: started.length
          ? Math.max(...started.map(item => item.startedAt))
          : null,
        dailyResetAtMs: this.dailyResetAtMs,
        startsLastMinute,
      };
      const decision = evaluateGeminiDispatch({
        snapshot,
        estimatedInputTokens: row.estimatedInputTokens,
        nowMs,
        limits,
        pollIntervalMs,
      });
      if (!decision.allowed) {
        if (decision.impossible) throw Object.assign(new Error("input too large"), { code: "GEMINI_DISPATCH_INPUT_TOO_LARGE" });
        return { acquired: false, retryAfterMs: decision.retryAfterMs, blockedBy: decision.blockedBy };
      }
      row.status = "active";
      row.startedAt = nowMs;
      row.leaseExpiresAt = nowMs + leaseDurationMs;
      row.queueWaitMs = Math.max(0, nowMs - row.requestedAt);
      row.activeAtStart = snapshot.activeCount + 1;
      return {
        acquired: true,
        startedAt: new Date(nowMs).toISOString(),
        queueWaitMs: row.queueWaitMs,
        activeAtStart: row.activeAtStart,
      };
    });
  }

  async finish({ id, outcome, providerStatus, inputTokens, latencyMs }) {
    const row = this.rows.get(id);
    if (!row || row.status !== "active") return;
    row.status = outcome;
    row.leaseExpiresAt = null;
    row.providerStatus = providerStatus;
    row.actualInputTokens = inputTokens;
    row.latencyMs = latencyMs;
  }

  async cancel(id) {
    const row = this.rows.get(id);
    if (row?.status === "queued") this.rows.delete(id);
  }
}

const immediateSleep = async () => {};

function makeDispatcher(storage, now, overrides = {}) {
  return createGeminiRequestDispatcher({
    storage,
    now,
    pollIntervalMs: 5,
    config: overrides,
  });
}

test("starts with the five approved conservative Gemini limits", () => {
  assert.deepEqual(GEMINI_DISPATCHER_DEFAULTS, {
    maxConcurrentRequests: 2,
    minStartIntervalMs: 5_000,
    maxRequestsPerMinute: 12,
    maxRequestsPerDay: 350,
    maxInputTokensPerMinute: 175_000,
  });
});

test("shared storage limits simultaneous calls across separate dispatcher instances", async () => {
  let currentTime = 10_000;
  const now = () => currentTime;
  const storage = new MemorySharedStorage(now);
  const firstDispatcher = makeDispatcher(storage, now, { minStartIntervalMs: 1 });
  const secondDispatcher = makeDispatcher(storage, now, { minStartIntervalMs: 1 });
  const thirdDispatcher = makeDispatcher(storage, now, { minStartIntervalMs: 1 });

  const first = await firstDispatcher.acquire({
    input: { messages: [{ role: "user", content: "first" }] },
    timeoutMs: 5_000,
    deadlineAt: currentTime + 10_000,
  });
  currentTime += 1;
  const second = await secondDispatcher.acquire({
    input: { messages: [{ role: "user", content: "second" }] },
    timeoutMs: 5_000,
    deadlineAt: currentTime + 10_000,
  });
  assert.equal(first.activeAtStart, 1);
  assert.equal(second.activeAtStart, 2);

  const thirdPending = thirdDispatcher.acquire({
    input: { messages: [{ role: "user", content: "third" }] },
    timeoutMs: 5_000,
    deadlineAt: currentTime + 10_000,
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal([...storage.rows.values()].filter(row => row.status === "queued").length, 1);

  await firstDispatcher.release(first, { outcome: "completed", providerStatus: 200, inputTokens: 8, latencyMs: 20 });
  currentTime += 1;
  const third = await thirdPending;
  assert.equal(third.activeAtStart, 2);
  assert.equal([...storage.rows.values()].filter(row => row.status === "active").length, 2);
  await secondDispatcher.release(second, { outcome: "completed", providerStatus: 200, inputTokens: 9, latencyMs: 21 });
  await thirdDispatcher.release(third, { outcome: "completed", providerStatus: 200, inputTokens: 10, latencyMs: 22 });
});

test("enforces the five-second minimum spacing between actual request starts", async () => {
  let currentTime = 0;
  const now = () => currentTime;
  const storage = new MemorySharedStorage(now);
  const dispatcher = createGeminiRequestDispatcher({
    storage,
    now,
    pollIntervalMs: 500,
    sleep: async ms => { currentTime += ms; },
  });

  const first = await dispatcher.acquire({
    input: { messages: [{ role: "user", content: "one" }] },
    deadlineAt: 20_000,
  });
  const second = await dispatcher.acquire({
    input: { messages: [{ role: "user", content: "two" }] },
    deadlineAt: 20_000,
  });
  assert.equal(Date.parse(second.startedAt) - Date.parse(first.startedAt), 5_000);
  await dispatcher.release(first, { outcome: "completed", providerStatus: 200 });
  await dispatcher.release(second, { outcome: "completed", providerStatus: 200 });
});

test("enforces the rolling RPM cap independently of start spacing", () => {
  const decision = evaluateGeminiDispatch({
    nowMs: 60_000,
    estimatedInputTokens: 10,
    limits: {
      ...GEMINI_DISPATCHER_DEFAULTS,
      minStartIntervalMs: 1,
      maxRequestsPerMinute: 2,
    },
    snapshot: {
      activeCount: 0,
      startsTodayCount: 2,
      lastStartedAtMs: 59_000,
      dailyResetAtMs: 86_400_000,
      startsLastMinute: [
        { startedAtMs: 0, inputTokens: 20 },
        { startedAtMs: 59_000, inputTokens: 20 },
      ],
    },
  });
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBy.includes("requests_per_minute"));
  assert.equal(decision.retryAfterMs, 1);
});

test("enforces the daily request budget until the Pacific-midnight reset", () => {
  const decision = evaluateGeminiDispatch({
    nowMs: 1_000,
    estimatedInputTokens: 10,
    limits: { ...GEMINI_DISPATCHER_DEFAULTS, maxRequestsPerDay: 1 },
    snapshot: {
      activeCount: 0,
      startsTodayCount: 1,
      lastStartedAtMs: 0,
      dailyResetAtMs: 86_400_000,
      startsLastMinute: [{ startedAtMs: 0, inputTokens: 10 }],
    },
  });
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBy.includes("requests_per_day"));
  assert.equal(decision.retryAfterMs, 86_399_001);
});

test("enforces the rolling input-token budget using provider usage when known", () => {
  const limits = { ...GEMINI_DISPATCHER_DEFAULTS, maxInputTokensPerMinute: 100 };
  const decision = evaluateGeminiDispatch({
    nowMs: 20_000,
    estimatedInputTokens: 30,
    limits,
    snapshot: {
      activeCount: 0,
      startsTodayCount: 1,
      lastStartedAtMs: 10_000,
      dailyResetAtMs: 86_400_000,
      startsLastMinute: [
        { startedAtMs: 10_000, inputTokens: 80 },
      ],
    },
  });
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockedBy.includes("input_tokens_per_minute"));
  assert.equal(decision.retryAfterMs, 50_001);
});

test("cancels a queued request when its caller aborts", async () => {
  let currentTime = 100;
  const now = () => currentTime;
  const storage = new MemorySharedStorage(now);
  const dispatcher = makeDispatcher(storage, now, { minStartIntervalMs: 1 });
  const activeOne = await dispatcher.acquire({
    input: { messages: [{ role: "user", content: "one" }] },
    deadlineAt: currentTime + 10_000,
  });
  currentTime += 1;
  const activeTwo = await dispatcher.acquire({
    input: { messages: [{ role: "user", content: "two" }] },
    deadlineAt: currentTime + 10_000,
  });

  const controller = new AbortController();
  const queued = dispatcher.acquire({
    input: { messages: [{ role: "user", content: "waiting" }] },
    signal: controller.signal,
    deadlineAt: currentTime + 10_000,
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(queued, error => error.code === "GEMINI_DISPATCH_ABORTED");
  assert.equal([...storage.rows.values()].filter(row => row.status === "queued").length, 0);

  await dispatcher.release(activeOne, { outcome: "completed", providerStatus: 200 });
  await dispatcher.release(activeTwo, { outcome: "completed", providerStatus: 200 });
});

test("reclaims expired in-flight leases and records provider status and latency", async () => {
  let currentTime = 1_000;
  const now = () => currentTime;
  const storage = new MemorySharedStorage(now);
  const dispatcher = createGeminiRequestDispatcher({
    storage,
    now,
    pollIntervalMs: 5,
    sleep: immediateSleep,
    config: { minStartIntervalMs: 1, maxConcurrentRequests: 1 },
  });
  const first = await dispatcher.acquire({
    input: { messages: [{ role: "user", content: "first" }] },
    timeoutMs: 1_000,
    deadlineAt: currentTime + 100_000,
  });
  const firstRow = storage.rows.get(first.id);
  currentTime = firstRow.leaseExpiresAt + 1;
  const second = await dispatcher.acquire({
    input: { messages: [{ role: "user", content: "second" }] },
    timeoutMs: 1_000,
    deadlineAt: currentTime + 10_000,
  });
  assert.equal(firstRow.status, "abandoned");
  await dispatcher.release(second, { outcome: "failed", providerStatus: 503, latencyMs: 700 });
  const secondRow = storage.rows.get(second.id);
  assert.equal(secondRow.status, "failed");
  assert.equal(secondRow.providerStatus, 503);
  assert.equal(secondRow.latencyMs, 700);
});

test("missing provider token usage keeps the reserved estimate for future TPM accounting", async () => {
  let currentTime = 500;
  const now = () => currentTime;
  const storage = new MemorySharedStorage(now);
  const dispatcher = createGeminiRequestDispatcher({
    storage,
    now,
    config: { minStartIntervalMs: 1 },
  });
  const lease = await dispatcher.acquire({
    input: { messages: [{ role: "user", content: "long enough request text for an estimate" }] },
    deadlineAt: currentTime + 10_000,
  });
  const row = storage.rows.get(lease.id);
  assert.ok(row.estimatedInputTokens > 0);

  await dispatcher.release(lease, {
    outcome: "completed",
    providerStatus: 200,
    inputTokens: null,
    latencyMs: 20,
  });

  assert.equal(row.actualInputTokens, null);
  assert.equal(row.providerStatus, 200);
  assert.equal(row.status, "completed");
});
