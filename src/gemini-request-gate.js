const GEMINI_REQUEST_GATE = Object.freeze({
  lockKey: "734921806252",
  queueTable: "mib_gemini_request_queue_slots",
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

async function tryTransactionLock(client) {
  const result = await client.query(
    "SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired",
    [GEMINI_REQUEST_GATE.lockKey],
  );
  return result.rows?.[0]?.acquired === true;
}

async function reserveQueueSlot(client) {
  const result = await client.query(
    "SELECT slot_id FROM " + GEMINI_REQUEST_GATE.queueTable +
    " ORDER BY slot_id LIMIT 1 FOR UPDATE SKIP LOCKED",
  );
  return result.rows?.[0]?.slot_id ?? null;
}

/**
 * Run one Gemini operation under a transaction-scoped PostgreSQL advisory lock.
 * Transaction-scoped locks also work with Neon/PgBouncer transaction pooling.
 * Five database row locks bound the number of requests waiting behind the active one.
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

  let transactionOpen = false;
  let destroyConnection = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    let requestLockAcquired = await tryTransactionLock(client);
    if (!requestLockAcquired) {
      const queueSlot = await reserveQueueSlot(client);
      if (queueSlot == null) {
        // The active request may have completed while capacity was checked.
        requestLockAcquired = await tryTransactionLock(client);
        if (!requestLockAcquired) {
          throw gateError("GEMINI_QUEUE_FULL", "The Gemini request queue is full");
        }
      }

      while (!requestLockAcquired) {
        const remainingMs = deadline - now();
        if (remainingMs <= 0) {
          throw gateError("GEMINI_QUEUE_TIMEOUT", "Timed out while waiting for a Gemini request slot");
        }

        requestLockAcquired = await tryTransactionLock(client);
        if (!requestLockAcquired) {
          await pause(Math.min(pollIntervalMs, remainingMs));
        }
      }
    }

    try {
      return await operation();
    } finally {
      // Keep the transaction lock for the short cooldown before allowing the
      // next request to start.
      if (cooldownMs > 0) await pause(cooldownMs);
    }
  } finally {
    if (transactionOpen) {
      try {
        // The gate transaction contains locks only; rollback releases both the
        // inference lock and any reserved queue row without writing application data.
        await client.query("ROLLBACK");
      } catch (error) {
        destroyConnection = true;
        console.error("[MIB AI] Could not release the Gemini request transaction:", error);
      }
    }
    client.release(destroyConnection);
  }
}

export { GEMINI_REQUEST_GATE };
