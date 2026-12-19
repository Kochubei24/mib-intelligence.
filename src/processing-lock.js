export const PROCESSING_LOCK_TTL_MS = 30 * 60 * 1000;

export async function acquireProcessingLock(db, token = crypto.randomUUID(), now = Date.now()) {
  const result = await db.prepare(
    "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until " +
    "WHERE mib_processing_lock.lease_until <= ?"
  ).bind(token, now + PROCESSING_LOCK_TTL_MS, now).run();
  return result.meta?.changes ? token : null;
}

export async function releaseProcessingLock(db, token) {
  await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(token).run();
}

export async function renewHistoryJobProcessingLock(db, jobId, now = Date.now()) {
  const renewed = await db.prepare(
    "UPDATE mib_processing_lock AS lock SET lease_until = ? " +
    "FROM history_analysis_jobs AS job " +
    "WHERE lock.id = 1 AND lock.token = job.processing_lock_token AND job.id = ? " +
    "RETURNING lock.token"
  ).bind(now + PROCESSING_LOCK_TTL_MS, jobId).first();
  if (!renewed?.token) throw new Error("History analysis Workflow no longer owns the global MIB processing lock");
  return renewed.token;
}
