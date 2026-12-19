export const PROCESSING_LOCK_TTL_MS = 30 * 60 * 1000;

export async function acquireProcessingLock(db, token = crypto.randomUUID(), now = Date.now()) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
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
      "RETURNING lock.token"
    ).bind(now + PROCESSING_LOCK_TTL_MS, jobId).first();
    if (!renewed?.token) throw new Error("History analysis Workflow no longer owns the global MIB processing lock");
    return renewed.token;
  });
}

export async function claimHistoryJobProcessingLock(db, jobId, now = Date.now()) {
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtextextended('mib-global-processing-slot', 0))").run();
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
