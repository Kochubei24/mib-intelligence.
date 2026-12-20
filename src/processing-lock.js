import { failExpiredTelegramUpdateTasks } from "./telegram-update-tasks.js";
export const PROCESSING_LOCK_TTL_MS = 30 * 60 * 1000;

export async function hasActiveHistoryJobProcessingLock(tx, jobId, executionToken, executionGeneration) {
  if (!executionToken || !Number.isSafeInteger(Number(executionGeneration))) return false;
  await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
  const active = await tx.prepare(
    "SELECT lock.token FROM mib_processing_lock AS lock " +
    "JOIN history_analysis_jobs AS job ON job.id = ? " +
    "WHERE lock.id = 1 AND lock.token = ? AND job.processing_lock_token = ? " +
    "AND job.execution_generation = ? " +
    "AND ((job.status IN ('queued', 'running') AND job.processing_deadline_at > NOW()) " +
    "OR (job.status IN ('completed', 'sending') AND job.delivery_deadline_at > NOW())) " +
    "AND lock.lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint"
  ).bind(jobId, executionToken, executionToken, Number(executionGeneration)).first();
  return Boolean(active?.token);
}

export async function hasCurrentHistoryJobExecutionIdentity(tx, jobId, executionToken, executionGeneration) {
  if (!executionToken || !Number.isSafeInteger(Number(executionGeneration))) return false;
  await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
  const current = await tx.prepare(
    "SELECT job.id FROM history_analysis_jobs AS job " +
    "LEFT JOIN mib_processing_lock AS lock ON lock.id = 1 " +
    "WHERE job.id = ? AND job.processing_lock_token = ? AND job.execution_generation = ? " +
    "AND (lock.token IS NULL OR lock.token = ?)"
  ).bind(jobId, executionToken, Number(executionGeneration), executionToken).first();
  return Boolean(current?.id);
}

export async function getActiveHistoryJobProcessingIdentity(db, jobId, now = Date.now()) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    return tx.prepare(
      "SELECT job.processing_lock_token AS token, job.execution_generation AS generation " +
      "FROM history_analysis_jobs AS job " +
      "JOIN mib_processing_lock AS lock ON lock.id = 1 AND lock.token = job.processing_lock_token " +
      "WHERE job.id = ? AND job.workflow_run_id IS NULL AND lock.lease_until > ? " +
      "AND ((job.status IN ('queued', 'running') AND job.processing_deadline_at > NOW()) " +
      "OR (job.status IN ('completed', 'sending') AND job.delivery_deadline_at > NOW()))"
    ).bind(jobId, now).first();
  });
}

export async function acquireProcessingLock(
  db,
  token = crypto.randomUUID(),
  now = Date.now(),
  { allowPendingTelegramTasks = false, allowPendingUpdateId = null } = {},
) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    // Resolve every expired task through the same durable deadline logic
    // before evaluating whether a new owner may claim the single global slot.
    await failExpiredTelegramUpdateTasks(tx);

    if (!allowPendingTelegramTasks) {
      // A response that is still being prepared/delivered owns the single MIB
      // response slot even if its webhook invocation has already returned.
      const pending = await tx.prepare(
        "SELECT update_id FROM mib_telegram_update_tasks " +
        "WHERE (status IN ('prepared', 'delivering', 'blocked') OR (status = 'processing' AND lease_until > NOW())) " +
        "AND (?::bigint IS NULL OR update_id <> ?::bigint) LIMIT 1"
      ).bind(allowPendingUpdateId, allowPendingUpdateId).first();
      if (pending) return null;
    }
    const result = await tx.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until " +
      "WHERE mib_processing_lock.lease_until <= ?"
    ).bind(token, now + PROCESSING_LOCK_TTL_MS, now).run();
    return result.meta?.changes ? token : null;
  });
}

export async function releaseProcessingLock(db, token) {
  await db.transaction(async tx => {
    // Serialize release with pending-memory markers and competing lock claims.
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    await tx.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(token).run();
  });
}


// Renew a synchronous webhook's lease only while its token still owns an
// unexpired lock. An expired owner must not be able to resurrect a lease
// after another request has become eligible to claim the global slot.
export async function renewProcessingLock(db, token, now = Date.now()) {
  if (!token) return false;
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const renewed = await tx.prepare(
      "UPDATE mib_processing_lock SET lease_until = ? " +
      "WHERE id = 1 AND token = ? AND lease_until > ? RETURNING token"
    ).bind(now + PROCESSING_LOCK_TTL_MS, token, now).first();
    return renewed?.token === token;
  });
}

export async function renewHistoryJobProcessingLock(db, jobId, executionToken, executionGeneration, now = Date.now()) {
  if (!executionToken || !Number.isSafeInteger(Number(executionGeneration))) throw new TypeError("An immutable history execution identity is required");
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const renewed = await tx.prepare(
      "UPDATE mib_processing_lock AS lock SET lease_until = LEAST(?, " +
      "(EXTRACT(EPOCH FROM CASE WHEN job.status IN ('queued', 'running') THEN job.processing_deadline_at " +
      "WHEN job.status IN ('completed', 'sending') THEN job.delivery_deadline_at END) * 1000)::bigint) " +
      "FROM history_analysis_jobs AS job " +
      "WHERE lock.id = 1 AND lock.token = ? AND job.id = ? AND job.processing_lock_token = ? " +
      "AND job.execution_generation = ? " +
      "AND ((job.status IN ('queued', 'running') AND job.processing_deadline_at > NOW()) " +
      "OR (job.status IN ('completed', 'sending') AND job.delivery_deadline_at > NOW())) " +
      "AND lock.lease_until > ? RETURNING lock.token"
    ).bind(now + PROCESSING_LOCK_TTL_MS, executionToken, jobId, executionToken, Number(executionGeneration), now).first();
    if (!renewed?.token) throw new Error("History analysis Workflow no longer owns the global MIB processing lock");
    return renewed.token;
  });
}
export async function extendHistoryJobProcessingLockForRetry(db, jobId, executionToken, executionGeneration, retryAfterMs, now = Date.now()) {
  const delay = Number(retryAfterMs);
  if (!executionToken || !Number.isSafeInteger(Number(executionGeneration))) throw new TypeError("An immutable history execution identity is required");
  if (!Number.isSafeInteger(delay) || delay <= 0) throw new TypeError("A positive safe retry delay is required");
  const leaseUntil = now + delay + PROCESSING_LOCK_TTL_MS;
  if (!Number.isSafeInteger(leaseUntil)) throw new RangeError("The requested Workflow retry lease is outside the safe timestamp range");
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const renewed = await tx.prepare(
      "UPDATE mib_processing_lock AS lock SET lease_until = LEAST(GREATEST(lock.lease_until, ?), " +
      "(EXTRACT(EPOCH FROM job.delivery_deadline_at) * 1000)::bigint) " +
      "FROM history_analysis_jobs AS job WHERE lock.id = 1 AND lock.token = ? AND job.id = ? " +
      "AND job.processing_lock_token = ? AND job.execution_generation = ? " +
      "AND job.status = 'sending' AND job.delivery_deadline_at > NOW() " +
      "AND lock.lease_until > ? RETURNING lock.token"
    ).bind(leaseUntil, executionToken, jobId, executionToken, Number(executionGeneration), now).first();
    if (!renewed?.token) throw new Error("History analysis Workflow no longer owns the global MIB processing lock");
    return renewed.token;
  });
}
export async function claimHistoryJobProcessingLock(db, jobId, now = Date.now()) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    // Use the shared terminalization path so expired Telegram tasks cannot
    // leave their corresponding global processing lock behind.
    await failExpiredTelegramUpdateTasks(tx);
    const pending = await tx.prepare(
      "SELECT update_id FROM mib_telegram_update_tasks " +
      "WHERE status = 'blocked' OR (status IN ('prepared', 'delivering') AND delivery_deadline_at > NOW()) " +
      "OR (status = 'processing' AND lease_until > NOW() AND processing_deadline_at > NOW()) LIMIT 1"
    ).first();
    if (pending) return null;
    const job = await tx.prepare(
      "SELECT processing_lock_token, execution_generation, status, processing_deadline_at, delivery_deadline_at " +
      "FROM history_analysis_jobs WHERE id = ? AND status IN ('queued', 'running', 'completed', 'sending') " +
      "AND ((status IN ('queued', 'running') AND processing_deadline_at > NOW()) " +
      "OR (status IN ('completed', 'sending') AND delivery_deadline_at > NOW())) FOR UPDATE"
    ).bind(jobId).first();
    if (!job) return null;
    const token = crypto.randomUUID();
    const generation = Number(job.execution_generation || 1) + 1;
    const deadlineAt = ['completed', 'sending'].includes(job.status)
      ? job.delivery_deadline_at
      : job.processing_deadline_at;
    const deadlineMs = new Date(deadlineAt).getTime();
    if (!Number.isFinite(deadlineMs) || deadlineMs <= now) return null;
    const leaseUntil = Math.min(now + PROCESSING_LOCK_TTL_MS, deadlineMs);
    const claimed = await tx.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until " +
      "WHERE mib_processing_lock.lease_until <= ? RETURNING token"
    ).bind(token, leaseUntil, now).first();
    if (!claimed?.token) return null;
    const updated = await tx.prepare(
      "UPDATE history_analysis_jobs SET processing_lock_token = ?, execution_generation = ?, " +
      "workflow_run_id = NULL, workflow_start_next_attempt_at = NOW(), updated_at = NOW() " +
      "WHERE id = ? AND execution_generation = ? AND status IN ('queued', 'running', 'completed', 'sending') " +
      "AND ((status IN ('queued', 'running') AND processing_deadline_at > NOW()) " +
      "OR (status IN ('completed', 'sending') AND delivery_deadline_at > NOW())) RETURNING id"
    ).bind(token, generation, jobId, Number(job.execution_generation || 1)).first();
    if (!updated?.id) {
      await tx.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(token).run();
      return null;
    }
    return { token, generation };
  });
}
export async function adoptHistoryJobProcessingLock(db, jobId, token, now = Date.now()) {
  if (!token) return null;
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const job = await tx.prepare(
      "SELECT execution_generation, processing_lock_token, status, processing_deadline_at, delivery_deadline_at " +
      "FROM history_analysis_jobs WHERE id = ? AND status IN ('queued', 'running', 'completed', 'sending') " +
      "AND ((status IN ('queued', 'running') AND processing_deadline_at > NOW()) " +
      "OR (status IN ('completed', 'sending') AND delivery_deadline_at > NOW())) FOR UPDATE"
    ).bind(jobId).first();
    if (!job) return null;
    const deadlineAt = ['completed', 'sending'].includes(job.status)
      ? job.delivery_deadline_at
      : job.processing_deadline_at;
    const deadlineMs = new Date(deadlineAt).getTime();
    if (!Number.isFinite(deadlineMs) || deadlineMs <= now) return null;
    const leaseUntil = Math.min(now + PROCESSING_LOCK_TTL_MS, deadlineMs);
    const renewed = await tx.prepare(
      "UPDATE mib_processing_lock SET lease_until = ? WHERE id = 1 AND token = ? AND lease_until > ? RETURNING token"
    ).bind(leaseUntil, token, now).first();
    if (renewed?.token !== token) return null;
    if (job.processing_lock_token === token) {
      return { token, generation: Number(job.execution_generation || 1), adopted: false };
    }
    const generation = Number(job.execution_generation || 1) + 1;
    const adopted = await tx.prepare(
      "UPDATE history_analysis_jobs SET processing_lock_token = ?, execution_generation = ?, " +
      "workflow_run_id = NULL, workflow_start_next_attempt_at = NOW(), updated_at = NOW() " +
      "WHERE id = ? AND execution_generation = ? RETURNING id"
    ).bind(token, generation, jobId, Number(job.execution_generation || 1)).first();
    return adopted?.id ? { token, generation, adopted: true } : null;
  });
}
