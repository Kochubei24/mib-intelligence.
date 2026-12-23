import { randomUUID } from "node:crypto";

const GEMINI_REQUEST_GATE = Object.freeze({
  lockKey: "734921806252",
  queueTable: "mib_gemini_request_queue_slots",
  maxQueuedRequests: 5,
  waitTimeoutMs: 60_000,
  pollIntervalMs: 200,
  cooldownMs: 1_000,
  queueReservationTtlMs: 120_000,
});

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function gateError(code, message) {
  const error = new Error(message);
  error.name = "GeminiRequestQueueError";
  error.code = code;
  error.provider = "gemini";
  return error;
}

async function reserveQueueSlot(db, token) {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      "WITH candidate AS (" +
        "SELECT slot_id FROM " + GEMINI_REQUEST_GATE.queueTable +
        " WHERE reservation_token IS NULL OR reserved_until < NOW()" +
        " ORDER BY slot_id LIMIT 1 FOR UPDATE SKIP LOCKED" +
      ") " +
      "UPDATE " + GEMINI_REQUEST_GATE.queueTable + " AS slots " +
      "SET reservation_token = $1, reserved_until = NOW() + ($2::bigint * INTERVAL '1 millisecond') " +
      "FROM candidate WHERE slots.slot_id = candidate.slot_id " +
      "RETURNING slots.slot_id",
      [token, GEMINI_REQUEST_GATE.queueReservationTtlMs],
    );
    await client.query("COMMIT");
    return result.rows?.[0]?.slot_id ?? null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function releaseQueueSlot(db, token) {
  if (!token) return;
  await db.pool.query(
    "UPDATE " + GEMINI_REQUEST_GATE.queueTable +
    " SET reservation_token = NULL, reserved_until = NULL WHERE reservation_token = $1",
    [token],
  );
}

async function beginAndTryRequestLock(client) {
  await client.query("BEGIN");
  try {
    const result = await client.query(
      "SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired",
      [GEMINI_REQUEST_GATE.lockKey],
    );
    if (result.rows?.[0]?.acquired === true) return true;
    await client.query("ROLLBACK");
    return false;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * Run one Gemini operation under a transaction-scoped PostgreSQL advisory lock.
 * Five short-lived database reservations bound the waiting queue. Queue
 * reservations are released as soon as a waiter acquires the global lock.
 */
export async function withGeminiRequestSlot(db, operation, options = {}) {
  if (typeof operation !== "function") {
    throw new TypeError("Gemini request slot requires an operation");
  }
  if (typeof db?.pool?.connect !== "function" || typeof db?.pool?.query !== "function") {
    throw new Error("A PostgreSQL connection pool is required for the global Gemini request gate");
  }

  const waitTimeoutMs = Math.max(0, Number(options.waitTimeoutMs ?? GEMINI_REQUEST_GATE.waitTimeoutMs));
  const pollIntervalMs = Math.max(1, Number(options.pollIntervalMs ?? GEMINI_REQUEST_GATE.pollIntervalMs));
  const cooldownMs = Math.max(0, Number(options.cooldownMs ?? GEMINI_REQUEST_GATE.cooldownMs));
  const now = options.now || Date.now;
  const pause = options.sleep || sleep;
  const deadline = now() + waitTimeoutMs;
  const queueToken = randomUUID();

  let client = null;
  let transactionOpen = false;
  let queueReservationHeld = false;
  let destroyConnection = false;

  const attemptLock = async () => {
    const candidate = await db.pool.connect();
    try {
      const acquired = await beginAndTryRequestLock(candidate);
      if (acquired) {
        client = candidate;
        transactionOpen = true;
        return true;
      }
      candidate.release();
      return false;
    } catch (error) {
      candidate.release(true);
      throw error;
    }
  };

  try {
    let requestLockHeld = await attemptLock();

    if (!requestLockHeld) {
      queueReservationHeld = (await reserveQueueSlot(db, queueToken)) != null;

      if (!queueReservationHeld) {
        // A request may have released the main lock while queue capacity was checked.
        requestLockHeld = await attemptLock();
        if (!requestLockHeld) {
          throw gateError("GEMINI_QUEUE_FULL", "The Gemini request queue is full");
        }
      } else {
        while (!requestLockHeld) {
          const remainingMs = deadline - now();
          if (remainingMs <= 0) {
            throw gateError("GEMINI_QUEUE_TIMEOUT", "Timed out while waiting for a Gemini request slot");
          }

          requestLockHeld = await attemptLock();
          if (!requestLockHeld) {
            await pause(Math.min(pollIntervalMs, remainingMs));
          }
        }

        // The global lock is now held by this transaction. Release the separate
        // queue reservation immediately so the seat is available to another waiter.
        await releaseQueueSlot(db, queueToken);
        queueReservationHeld = false;
      }
    }

    try {
      return await operation();
    } finally {
      if (cooldownMs > 0) await pause(cooldownMs);
    }
  } finally {
    if (transactionOpen && client) {
      try {
        await client.query("ROLLBACK");
        transactionOpen = false;
      } catch (error) {
        destroyConnection = true;
        console.error("[MIB AI] Could not release the Gemini request transaction:", error);
      }
    }
    if (queueReservationHeld) {
      try {
        await releaseQueueSlot(db, queueToken);
        queueReservationHeld = false;
      } catch (error) {
        console.error("[MIB AI] Could not release Gemini queue reservation; it will expire automatically:", error);
      }
    }
    client?.release(destroyConnection);
  }
}

export { GEMINI_REQUEST_GATE };
