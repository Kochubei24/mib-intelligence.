import { randomUUID } from "node:crypto";

export const GEMINI_DISPATCHER_DEFAULTS = Object.freeze({
  maxConcurrentRequests: 2,
  minStartIntervalMs: 5_000,
  maxRequestsPerMinute: 12,
  maxRequestsPerDay: 350,
  maxInputTokensPerMinute: 175_000,
});

const POSTGRES_DISPATCH_LOCK_ID = 734921806252n;
const RATE_WINDOW_MS = 60_000;

function positiveInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(maximum, parsed)
    : fallback;
}

function normalizeLimits(value = {}) {
  return {
    maxConcurrentRequests: positiveInteger(value.maxConcurrentRequests, GEMINI_DISPATCHER_DEFAULTS.maxConcurrentRequests, 32),
    minStartIntervalMs: positiveInteger(value.minStartIntervalMs, GEMINI_DISPATCHER_DEFAULTS.minStartIntervalMs, 60_000),
    maxRequestsPerMinute: positiveInteger(value.maxRequestsPerMinute, GEMINI_DISPATCHER_DEFAULTS.maxRequestsPerMinute, 10_000),
    maxRequestsPerDay: positiveInteger(value.maxRequestsPerDay, GEMINI_DISPATCHER_DEFAULTS.maxRequestsPerDay, 1_000_000),
    maxInputTokensPerMinute: positiveInteger(value.maxInputTokensPerMinute, GEMINI_DISPATCHER_DEFAULTS.maxInputTokensPerMinute, 10_000_000),
  };
}

function dateMilliseconds(value) {
  if (value == null) return null;
  const number = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(number) ? number : null;
}

function inputTokenEstimate(input) {
  let serialized;
  try {
    serialized = JSON.stringify(input ?? {});
  } catch {
    serialized = String(input ?? "");
  }
  // Gemini's TPM quota is based on input tokens. UTF-8 bytes / 4 is a
  // deliberately conservative admission estimate; successful responses
  // replace it with the provider's reported prompt token count.
  const byteLength = new TextEncoder().encode(serialized).length;
  return Math.max(1, Math.ceil(byteLength / 4));
}

export function evaluateGeminiDispatch({ snapshot, estimatedInputTokens, nowMs, limits, pollIntervalMs = 500 }) {
  const waits = [];
  const activeCount = Number(snapshot?.activeCount || 0);
  const starts = Array.isArray(snapshot?.startsLastMinute) ? snapshot.startsLastMinute : [];
  const startsToday = Number(snapshot?.startsTodayCount || 0);
  const lastStartedRaw = snapshot?.lastStartedAtMs;
  const lastStartedAtMs = lastStartedRaw == null || !Number.isFinite(Number(lastStartedRaw))
    ? null
    : Number(lastStartedRaw);

  if (activeCount >= limits.maxConcurrentRequests) {
    waits.push({ code: "concurrency", waitMs: pollIntervalMs });
  }

  if (lastStartedAtMs != null) {
    const remaining = limits.minStartIntervalMs - (nowMs - lastStartedAtMs);
    if (remaining > 0) waits.push({ code: "start_interval", waitMs: remaining });
  }

  if (starts.length >= limits.maxRequestsPerMinute) {
    const first = starts[0];
    waits.push({
      code: "requests_per_minute",
      waitMs: Math.max(1, Number(first.startedAtMs) + RATE_WINDOW_MS - nowMs + 1),
    });
  }

  if (startsToday >= limits.maxRequestsPerDay) {
    const resetAt = Number(snapshot?.dailyResetAtMs);
    waits.push({
      code: "requests_per_day",
      waitMs: Number.isFinite(resetAt) ? Math.max(1, resetAt - nowMs + 1) : RATE_WINDOW_MS,
    });
  }

  const inputTokens = Math.max(1, Math.trunc(Number(estimatedInputTokens) || 1));
  if (inputTokens > limits.maxInputTokensPerMinute) {
    return {
      allowed: false,
      impossible: true,
      blockedBy: "single_request_exceeds_input_token_budget",
      retryAfterMs: 0,
    };
  }

  const tokensInWindow = starts.reduce((sum, item) => sum + Math.max(0, Number(item.inputTokens) || 0), 0);
  if (tokensInWindow + inputTokens > limits.maxInputTokensPerMinute) {
    let remainingTokens = tokensInWindow;
    let tokenWaitMs = null;
    for (const item of starts) {
      remainingTokens -= Math.max(0, Number(item.inputTokens) || 0);
      if (remainingTokens + inputTokens <= limits.maxInputTokensPerMinute) {
        tokenWaitMs = Math.max(1, Number(item.startedAtMs) + RATE_WINDOW_MS - nowMs + 1);
        break;
      }
    }
    waits.push({ code: "input_tokens_per_minute", waitMs: tokenWaitMs ?? RATE_WINDOW_MS });
  }

  if (!waits.length) return { allowed: true, blockedBy: null, retryAfterMs: 0 };
  const blocker = waits.reduce((largest, item) => item.waitMs > largest.waitMs ? item : largest);
  return {
    allowed: false,
    impossible: false,
    blockedBy: waits.map(item => item.code),
    retryAfterMs: Math.max(1, blocker.waitMs),
  };
}

function abortError() {
  const error = new Error("Gemini dispatcher queue wait was cancelled");
  error.name = "AbortError";
  error.code = "GEMINI_DISPATCH_ABORTED";
  return error;
}

function dispatchError(message, code) {
  const error = new Error(message);
  error.name = "GeminiDispatchError";
  error.code = code;
  return error;
}

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, Math.max(1, ms));
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    function finish() {
      cleanup();
      resolve();
    }
    function onAbort() {
      cleanup();
      reject(abortError());
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function makePostgresStorage(db) {
  if (!db?.prepare || typeof db.transaction !== "function") {
    throw new TypeError("Gemini dispatcher requires the Agent Lab PostgreSQL database");
  }

  return {
    async enqueue(request) {
      await db.prepare(
        "INSERT INTO agent_lab_gemini_dispatch_requests " +
        "(request_id, status, stage, requested_at, estimated_input_tokens) " +
        "VALUES (?, 'queued', ?, clock_timestamp(), ?)"
      ).bind(request.id, request.stage, request.estimatedInputTokens).run();
    },

    async tryStart({ id, limits, leaseDurationMs, pollIntervalMs }) {
      return db.transaction(async tx => {
        await tx.prepare("SELECT pg_advisory_xact_lock(?::bigint)").bind(POSTGRES_DISPATCH_LOCK_ID.toString()).first();

        await tx.prepare(
          "UPDATE agent_lab_gemini_dispatch_requests " +
          "SET status = 'abandoned', finished_at = clock_timestamp(), lease_expires_at = NULL " +
          "WHERE status = 'active' AND lease_expires_at <= clock_timestamp()"
        ).run();
        await tx.prepare(
          "DELETE FROM agent_lab_gemini_dispatch_requests " +
          "WHERE started_at < clock_timestamp() - INTERVAL '26 hours' " +
          "OR (status = 'queued' AND requested_at < clock_timestamp() - INTERVAL '3 minutes')"
        ).run();

        const firstQueued = await tx.prepare(
          "SELECT request_id FROM agent_lab_gemini_dispatch_requests " +
          "WHERE status = 'queued' ORDER BY requested_at ASC, request_id ASC LIMIT 1"
        ).first();
        if (!firstQueued || String(firstQueued.request_id) !== String(id)) {
          return { acquired: false, retryAfterMs: pollIntervalMs };
        }

        const request = await tx.prepare(
          "SELECT estimated_input_tokens FROM agent_lab_gemini_dispatch_requests " +
          "WHERE request_id = ? AND status = 'queued'"
        ).bind(id).first();
        if (!request) return { acquired: false, retryAfterMs: pollIntervalMs };

        const aggregate = await tx.prepare(
          "SELECT " +
          "(SELECT COUNT(*) FROM agent_lab_gemini_dispatch_requests " +
          " WHERE status = 'active' AND lease_expires_at > clock_timestamp())::integer AS active_count, " +
          "(SELECT COUNT(*) FROM agent_lab_gemini_dispatch_requests " +
          " WHERE started_at >= ((date_trunc('day', clock_timestamp() AT TIME ZONE 'America/Los_Angeles')) " +
          " AT TIME ZONE 'America/Los_Angeles'))::integer AS starts_today_count, " +
          "(SELECT MAX(started_at) FROM agent_lab_gemini_dispatch_requests) AS last_started_at, " +
          "clock_timestamp() AS db_now, " +
          "((date_trunc('day', clock_timestamp() AT TIME ZONE 'America/Los_Angeles') + INTERVAL '1 day') " +
          " AT TIME ZONE 'America/Los_Angeles') AS daily_reset_at"
        ).first();

        const eventResult = await tx.prepare(
          "SELECT started_at, COALESCE(actual_input_tokens, estimated_input_tokens)::integer AS input_tokens " +
          "FROM agent_lab_gemini_dispatch_requests " +
          "WHERE started_at >= clock_timestamp() - INTERVAL '1 minute' " +
          "ORDER BY started_at ASC"
        ).all();

        const nowMs = dateMilliseconds(aggregate?.db_now) ?? Date.now();
        const snapshot = {
          activeCount: Number(aggregate?.active_count || 0),
          startsTodayCount: Number(aggregate?.starts_today_count || 0),
          lastStartedAtMs: dateMilliseconds(aggregate?.last_started_at),
          dailyResetAtMs: dateMilliseconds(aggregate?.daily_reset_at),
          startsLastMinute: (eventResult?.results || []).map(item => ({
            startedAtMs: dateMilliseconds(item.started_at),
            inputTokens: Number(item.input_tokens || 0),
          })).filter(item => item.startedAtMs != null),
        };
        const decision = evaluateGeminiDispatch({
          snapshot,
          estimatedInputTokens: Number(request.estimated_input_tokens),
          nowMs,
          limits,
          pollIntervalMs,
        });
        if (!decision.allowed) {
          if (decision.impossible) {
            throw dispatchError(
              "This Gemini prompt is larger than the configured input-token budget",
              "GEMINI_DISPATCH_INPUT_TOO_LARGE",
            );
          }
          return { acquired: false, retryAfterMs: decision.retryAfterMs, blockedBy: decision.blockedBy };
        }

        await tx.prepare(
          "UPDATE agent_lab_gemini_dispatch_requests SET " +
          "status = 'active', " +
          "started_at = clock_timestamp(), " +
          "lease_expires_at = clock_timestamp() + (?::bigint * INTERVAL '1 millisecond'), " +
          "queue_wait_ms = GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - requested_at)) * 1000))::integer, " +
          "concurrent_at_start = ? " +
          "WHERE request_id = ? AND status = 'queued'"
        ).bind(leaseDurationMs, snapshot.activeCount + 1, id).run();

        const started = await tx.prepare(
          "SELECT started_at, queue_wait_ms, concurrent_at_start " +
          "FROM agent_lab_gemini_dispatch_requests WHERE request_id = ?"
        ).bind(id).first();
        return {
          acquired: true,
          startedAt: started?.started_at || new Date(nowMs).toISOString(),
          queueWaitMs: Number(started?.queue_wait_ms || 0),
          activeAtStart: Number(started?.concurrent_at_start || snapshot.activeCount + 1),
          estimatedInputTokens: Number(request.estimated_input_tokens),
        };
      });
    },

    async finish({ id, outcome, providerStatus, inputTokens, latencyMs }) {
      await db.prepare(
        "UPDATE agent_lab_gemini_dispatch_requests SET " +
        "status = ?, finished_at = clock_timestamp(), lease_expires_at = NULL, " +
        "actual_input_tokens = COALESCE(?, actual_input_tokens), " +
        "provider_status = ?, latency_ms = ? " +
        "WHERE request_id = ? AND status = 'active'"
      ).bind(
        outcome === "completed" ? "completed" : "failed",
        Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? inputTokens : null,
        Number.isSafeInteger(providerStatus) ? providerStatus : null,
        Number.isSafeInteger(latencyMs) && latencyMs >= 0 ? latencyMs : null,
        id,
      ).run();
    },

    async cancel(id) {
      await db.prepare(
        "DELETE FROM agent_lab_gemini_dispatch_requests WHERE request_id = ? AND status = 'queued'"
      ).bind(id).run();
    },
  };
}

export function createGeminiRequestDispatcher({
  storage,
  config = {},
  now = Date.now,
  sleep = sleepWithSignal,
  pollIntervalMs = 500,
  idFactory = randomUUID,
} = {}) {
  if (!storage || typeof storage.enqueue !== "function" ||
      typeof storage.tryStart !== "function" ||
      typeof storage.finish !== "function" ||
      typeof storage.cancel !== "function") {
    throw new TypeError("Gemini dispatcher requires an atomic shared storage adapter");
  }

  const limits = normalizeLimits(config);
  const safePollIntervalMs = positiveInteger(pollIntervalMs, 500, 5_000);

  return {
    limits,

    async acquire({ input, stage = "agent-lab", timeoutMs = 20_000, signal = null, deadlineAt = null } = {}) {
      if (signal?.aborted) throw abortError();
      const requestedAt = now();
      const parsedDeadline = deadlineAt == null ? null : Number(deadlineAt);
      const absoluteDeadline = parsedDeadline != null && Number.isFinite(parsedDeadline)
        ? parsedDeadline
        : requestedAt + Math.max(30_000, positiveInteger(timeoutMs, 20_000, 55_000) + 30_000);
      const estimatedInputTokens = inputTokenEstimate(input);
      if (estimatedInputTokens > limits.maxInputTokensPerMinute) {
        throw dispatchError(
          "This Gemini prompt is larger than the configured input-token budget",
          "GEMINI_DISPATCH_INPUT_TOO_LARGE",
        );
      }

      const id = idFactory();
      await storage.enqueue({
        id,
        stage: String(stage || "agent-lab").slice(0, 80),
        estimatedInputTokens,
      });

      try {
        while (true) {
          if (signal?.aborted) throw abortError();
          const remainingMs = absoluteDeadline - now();
          if (remainingMs <= 0) {
            throw dispatchError(
              "The Agent Lab request deadline expired while waiting for Gemini capacity",
              "GEMINI_DISPATCH_QUEUE_TIMEOUT",
            );
          }
          const timeout = positiveInteger(timeoutMs, 20_000, 55_000);
          const leaseDurationMs = Math.min(120_000, Math.max(30_000, timeout + 15_000));
          const result = await storage.tryStart({
            id,
            limits,
            leaseDurationMs,
            pollIntervalMs: safePollIntervalMs,
          });
          if (result?.acquired) {
            const startedAtMs = dateMilliseconds(result.startedAt) ?? now();
            const queueWaitMs = Number.isFinite(Number(result.queueWaitMs))
              ? Math.max(0, Number(result.queueWaitMs))
              : Math.max(0, startedAtMs - requestedAt);
            const activeAtStart = positiveInteger(result.activeAtStart, 1, limits.maxConcurrentRequests);
            return {
              id,
              startedAt: result.startedAt || new Date(startedAtMs).toISOString(),
              queueWaitMs,
              activeAtStart,
              estimatedInputTokens,
            };
          }
          const retryAfterMs = positiveInteger(result?.retryAfterMs, safePollIntervalMs, 60_000);
          await sleep(Math.min(safePollIntervalMs, retryAfterMs, remainingMs), signal);
        }
      } catch (error) {
        await storage.cancel(id).catch(() => {});
        throw error;
      }
    },

    async release(lease, details = {}) {
      if (!lease?.id) return;
      const providerStatus = details.providerStatus == null ? null : Number(details.providerStatus);
      const inputTokens = details.inputTokens == null ? null : Number(details.inputTokens);
      const latencyMs = details.latencyMs == null ? null : Number(details.latencyMs);
      await storage.finish({
        id: lease.id,
        outcome: details.outcome === "completed" ? "completed" : "failed",
        providerStatus: providerStatus != null && Number.isSafeInteger(providerStatus) ? providerStatus : null,
        inputTokens: inputTokens != null && Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? inputTokens : null,
        latencyMs: latencyMs != null && Number.isSafeInteger(latencyMs) && latencyMs >= 0 ? latencyMs : null,
      });
    },
  };
}

export function createPostgresGeminiRequestDispatcher(db, options = {}) {
  return createGeminiRequestDispatcher({
    ...options,
    storage: makePostgresStorage(db),
  });
}
