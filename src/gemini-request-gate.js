const GEMINI_REQUEST_GATE = Object.freeze({
  lockKey: "734921806252",
  queueSlotBaseKey: "734921806253",
  maxQueuedRequests: 5,
  waitTimeoutMs: 60_000,
  pollIntervalMs: 200,
  cooldownMs: 1_000,
});

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function gateError(code, message) {
  const error = new Error(message);
  error.name = "GeminiRequestQueueError";
  error.code = code;
  error.provider = "gemini";
  return error;
}

async function tryAdvisoryLock(client, key) {
  const result = await client.query(
    "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
    [key],
  );
  return result.rows?.[0]?.acquired === true;
}

async function releaseAdvisoryLock(client, key) {
  const result = await client.query(
    "SELECT pg_advisory_unlock($1::bigint) AS unlocked",
    [key],
  );
  return result.rows?.[0]?.unlocked === true;
}

/**
 * Run one Gemini operation under a PostgreSQL session-level advisory lock.
 * The lock is shared by every Vercel instance using the same Neon database.
 * Up to five additional requests may wait; later requests fail fast.
 */
export async function withGeminiRequestSlot(db, operation, options = {}) {
  if (typeof operation !== "function") {
    throw new TypeError("Gemini request slot requires an operation");
  }
  if (typeof db?.pool?.connect !== "function") {
    throw new Error("A PostgreSQL connection pool is required for the global Gemini request gate");
  }

  const waitTimeoutMs = Math.max(0, Number(options.waitTimeoutMs ?? GEMINI_REQUEST_GATE.waitTimeoutMs));
  const pollIntervalMs = Math.max(1, Number(options.pollIntervalMs ?? GEMINI_REQUEST_GATE.pollIntervalMs));
  const cooldownMs = Math.max(0, Number(options.cooldownMs ?? GEMINI_REQUEST_GATE.cooldownMs));
  const maxQueuedRequests = Math.max(0, Math.min(20, Math.trunc(options.maxQueuedRequests ?? GEMINI_REQUEST_GATE.maxQueuedRequests)));
  const now = options.now || Date.now;
  const pause = options.sleep || sleep;
  const deadline = now() + waitTimeoutMs;

  let client;
  try {
    client = await db.pool.connect();
  } catch (cause) {
    if (now() >= deadline) {
      throw gateError("GEMINI_QUEUE_TIMEOUT", "Timed out while waiting for a Gemini request slot");
    }
    throw cause;
  }

  let requestLockAcquired = false;
  let queueLockKey = null;
  let destroyConnection = false;

  try {
    requestLockAcquired = await tryAdvisoryLock(client, GEMINI_REQUEST_GATE.lockKey);

    if (!requestLockAcquired) {
      for (let index = 0; index < maxQueuedRequests; index++) {
        const candidateKey = String(BigInt(GEMINI_REQUEST_GATE.queueSlotBaseKey) + BigInt(index));
        if (await tryAdvisoryLock(client, candidateKey)) {
          queueLockKey = candidateKey;
          break;
        }
      }

      if (queueLockKey == null) {
        // The active request may have finished while this request was checking
        // queue capacity. Give it one final chance before reporting a full queue.
        requestLockAcquired = await tryAdvisoryLock(client, GEMINI_REQUEST_GATE.lockKey);
        if (!requestLockAcquired) {
          throw gateError("GEMINI_QUEUE_FULL", "The Gemini request queue is full");
        }
      }

      while (!requestLockAcquired) {
        const remainingMs = deadline - now();
        if (remainingMs <= 0) {
          throw gateError("GEMINI_QUEUE_TIMEOUT", "Timed out while waiting for a Gemini request slot");
        }

        requestLockAcquired = await tryAdvisoryLock(client, GEMINI_REQUEST_GATE.lockKey);
        if (!requestLockAcquired) {
          await pause(Math.min(pollIntervalMs, remainingMs));
        }
      }
    }

    if (queueLockKey != null) {
      const released = await releaseAdvisoryLock(client, queueLockKey);
      queueLockKey = null;
      if (!released) {
        destroyConnection = true;
        throw new Error("Gemini queue slot ownership was lost");
      }
    }

    try {
      return await operation();
    } finally {
      // Keep the global lock for the short cooldown so the next model request
      // cannot start immediately after the current provider response.
      if (cooldownMs > 0) await pause(cooldownMs);
    }
  } finally {
    if (queueLockKey != null) {
      try {
        await releaseAdvisoryLock(client, queueLockKey);
      } catch (error) {
        destroyConnection = true;
        console.error("[MIB AI] Could not release Gemini queue slot:", error);
      }
    }
    if (requestLockAcquired) {
      try {
        await releaseAdvisoryLock(client, GEMINI_REQUEST_GATE.lockKey);
      } catch (error) {
        destroyConnection = true;
        console.error("[MIB AI] Could not release global Gemini request lock:", error);
      }
    }
    client.release(destroyConnection);
  }
}

export { GEMINI_REQUEST_GATE };
