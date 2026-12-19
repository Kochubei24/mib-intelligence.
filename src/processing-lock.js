export const PROCESSING_LOCK_TTL_MS = 30 * 60 * 1000;

export async function hasActiveHistoryJobProcessingLock(tx, job) {
  await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
  const active = await tx.prepare(
    "SELECT token FROM mib_processing_lock WHERE id = 1 AND token = ? " +
    "AND lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint"
  ).bind(job?.processing_lock_token).first();
  return Boolean(active?.token);
}

export async function acquireProcessingLock(
  db,
  token = crypto.randomUUID(),
  now = Date.now(),
  { allowPendingTelegramTasks = false, allowPendingHistoryFailureNotifications = false, allowPendingUpdateId = null } = {},
) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    // Expired execution-only tasks are terminal even when this caller is the
    // dedicated delivery-recovery worker. Their side effects are uncertain.
    await tx.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'failed', lease_token = NULL, lease_until = NULL, " +
      "last_error = COALESCE(last_error, 'Execution lease expired before a response was prepared'), updated_at = NOW() " +
      "WHERE status = 'processing' AND lease_until <= NOW() " +
      "AND (?::bigint IS NULL OR update_id <> ?::bigint)"
    ).bind(allowPendingUpdateId, allowPendingUpdateId).run();

    if (!allowPendingTelegramTasks) {
      // A response that is still being prepared/delivered owns the single MIB
      // response slot even if its webhook invocation has already returned.
      const pending = await tx.prepare(
        "SELECT update_id FROM mib_telegram_update_tasks " +
        "WHERE (status IN ('prepared', 'delivering') OR (status = 'processing' AND lease_until > NOW())) " +
        "AND (?::bigint IS NULL OR update_id <> ?::bigint) LIMIT 1"
      ).bind(allowPendingUpdateId, allowPendingUpdateId).first();
      if (pending) return null;
    }
    if (!allowPendingHistoryFailureNotifications) {
      const pendingNotice = await tx.prepare(
        "SELECT n.job_id FROM history_analysis_job_notifications n " +
        "JOIN history_analysis_jobs j ON j.id = n.job_id " +
        "WHERE j.status = 'failed' AND n.status IN ('pending', 'sending') LIMIT 1"
      ).first();
      if (pendingNotice) return null;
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

export async function renewHistoryJobProcessingLock(db, jobId, now = Date.now()) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const renewed = await tx.prepare(
      "UPDATE mib_processing_lock AS lock SET lease_until = ? " +
      "FROM history_analysis_jobs AS job " +
      "WHERE lock.id = 1 AND lock.token = job.processing_lock_token AND job.id = ? " +
      "AND lock.lease_until > ? RETURNING lock.token"
    ).bind(now + PROCESSING_LOCK_TTL_MS, jobId, now).first();
    if (!renewed?.token) throw new Error("History analysis Workflow no longer owns the global MIB processing lock");
    return renewed.token;
  });
}

export async function extendHistoryJobProcessingLockForRetry(db, jobId, retryAfterMs, now = Date.now()) {
  const delay = Number(retryAfterMs);
  if (!Number.isSafeInteger(delay) || delay <= 0) {
    throw new TypeError("A positive safe retry delay is required");
  }
  const leaseUntil = now + delay + PROCESSING_LOCK_TTL_MS;
  if (!Number.isSafeInteger(leaseUntil)) {
    throw new RangeError("The requested Workflow retry lease is outside the safe timestamp range");
  }
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const renewed = await tx.prepare(
      "UPDATE mib_processing_lock AS lock SET lease_until = GREATEST(lock.lease_until, ?) " +
      "FROM history_analysis_jobs AS job " +
      "WHERE lock.id = 1 AND lock.token = job.processing_lock_token AND job.id = ? " +
      "AND job.status = 'sending' AND lock.lease_until > ? RETURNING lock.token"
    ).bind(leaseUntil, jobId, now).first();
    if (!renewed?.token) {
      throw new Error("History analysis Workflow no longer owns the global MIB processing lock");
    }
    return renewed.token;
  });
}

export async function claimHistoryJobProcessingLock(db, jobId, now = Date.now()) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    await tx.prepare(
      "UPDATE mib_telegram_update_tasks SET status = 'failed', lease_token = NULL, lease_until = NULL, " +
      "last_error = COALESCE(last_error, 'Execution lease expired before a response was prepared'), updated_at = NOW() " +
      "WHERE status = 'processing' AND lease_until <= NOW()"
    ).run();
    const pending = await tx.prepare(
      "SELECT update_id FROM mib_telegram_update_tasks " +
      "WHERE status IN ('prepared', 'delivering') OR (status = 'processing' AND lease_until > NOW()) LIMIT 1"
    ).first();
    if (pending) return false;
    const pendingNotice = await tx.prepare(
      "SELECT n.job_id FROM history_analysis_job_notifications n " +
      "JOIN history_analysis_jobs j ON j.id = n.job_id " +
      "WHERE j.status = 'failed' AND n.status IN ('pending', 'sending') LIMIT 1"
    ).first();
    if (pendingNotice) return false;
    const job = await tx.prepare(
      "SELECT processing_lock_token FROM history_analysis_jobs WHERE id = ? FOR UPDATE"
    ).bind(jobId).first();
    if (!job) return false;

    const token = job.processing_lock_token || crypto.randomUUID();
    const claimed = await tx.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until " +
      "WHERE mib_processing_lock.lease_until <= ? OR mib_processing_lock.token = ? " +
      "RETURNING token"
    ).bind(token, now + PROCESSING_LOCK_TTL_MS, now, token).first();
    if (!claimed?.token) return false;

    await tx.prepare(
      "UPDATE history_analysis_jobs SET processing_lock_token = ? WHERE id = ?"
    ).bind(token, jobId).run();
    return true;
  });
}

export async function adoptHistoryJobProcessingLock(db, jobId, token, now = Date.now()) {
  if (!token) return false;
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
    const renewed = await tx.prepare(
      "UPDATE mib_processing_lock SET lease_until = ? " +
      "WHERE id = 1 AND token = ? AND lease_until > ? RETURNING token"
    ).bind(now + PROCESSING_LOCK_TTL_MS, token, now).first();
    if (renewed?.token !== token) return false;

    const adopted = await tx.prepare(
      "UPDATE history_analysis_jobs SET processing_lock_token = ? " +
      "WHERE id = ? AND status IN ('queued', 'running', 'completed', 'sending') RETURNING id"
    ).bind(token, jobId).first();
    return Boolean(adopted?.id);
  });
}
