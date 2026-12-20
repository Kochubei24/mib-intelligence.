// Outlast the 30-minute global processing lock so recovery cannot reclaim an update
// while the previous invocation still legitimately owns the global slot.
export const TELEGRAM_UPDATE_PROCESSING_LEASE_MS = 31 * 60 * 1000;

export function isValidTelegramUpdateId(updateId) {
  const value = Number(updateId);
  return Number.isSafeInteger(value) && value >= 0;
}

// Claim an update before entering the global processing slot. A duplicate that
// arrives while the original is still running receives a retryable response;
// after a crash, Telegram can reclaim the update once this lease expires.
export async function claimTelegramUpdate(db, updateId, now = Date.now()) {
  if (!isValidTelegramUpdateId(updateId)) {
    return { claimed: true, tracked: false };
  }

  const claimed = await db.prepare(
    "INSERT INTO mib_telegram_update_receipts (update_id, status, lease_until) " +
    "VALUES (?, 'processing', NOW() + (? * INTERVAL '1 millisecond')) " +
    "ON CONFLICT(update_id) DO UPDATE SET " +
    "status = 'processing', lease_until = excluded.lease_until, updated_at = NOW() " +
    "WHERE mib_telegram_update_receipts.status = 'processing' " +
    "AND mib_telegram_update_receipts.lease_until <= NOW() " +
    "RETURNING update_id"
  ).bind(Number(updateId), TELEGRAM_UPDATE_PROCESSING_LEASE_MS).first();

  if (claimed?.update_id != null) return { claimed: true, tracked: true };

  const existing = await db.prepare(
    "SELECT status, lease_until FROM mib_telegram_update_receipts WHERE update_id = ?"
  ).bind(Number(updateId)).first();

  if (existing?.status === "processing") {
    return { claimed: false, inProgress: true, leaseUntil: existing.lease_until ?? null };
  }
  return { claimed: false, duplicate: true, status: existing?.status ?? null };
}

export async function completeTelegramUpdate(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  const result = await db.prepare(
    "UPDATE mib_telegram_update_receipts SET status = 'completed', lease_until = NULL, updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'processing'"
  ).bind(Number(updateId)).run();
  return Number(result.meta?.changes || 0) === 1;
}

export async function ignoreTelegramUpdate(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  const result = await db.prepare(
    "UPDATE mib_telegram_update_receipts SET status = 'ignored', lease_until = NULL, updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'processing'"
  ).bind(Number(updateId)).run();
  return Number(result.meta?.changes || 0) === 1;
}

export async function markTelegramUpdateResponseDelivered(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  const result = await db.prepare(
    "UPDATE mib_telegram_update_receipts SET response_delivered = TRUE, updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'processing' AND response_delivered = FALSE"
  ).bind(Number(updateId)).run();
  return Number(result.meta?.changes || 0) === 1;
}

export async function hasTelegramUpdateResponseDelivered(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  const row = await db.prepare(
    "SELECT update_id FROM mib_telegram_update_receipts " +
    "WHERE update_id = ? AND response_delivered = TRUE"
  ).bind(Number(updateId)).first();
  return Boolean(row);
}

export async function releaseTelegramUpdateClaim(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  const completed = await db.prepare(
    "UPDATE mib_telegram_update_receipts SET status = 'completed', lease_until = NULL, updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'processing' AND response_delivered = TRUE"
  ).bind(Number(updateId)).run();
  if (Number(completed.meta?.changes || 0) === 1) return true;
  const released = await db.prepare(
    "DELETE FROM mib_telegram_update_receipts WHERE update_id = ? AND status = 'processing' " +
    "AND response_delivered = FALSE"
  ).bind(Number(updateId)).run();
  return Number(released.meta?.changes || 0) === 1;
}

// Make a failed webhook invocation retryable without deleting its receipt or
// cascading away a durable Telegram task. A previously delivered response stays terminal.
export async function releaseTelegramUpdateClaimForRetry(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  const released = await db.prepare(
    "UPDATE mib_telegram_update_receipts SET " +
    "status = CASE WHEN response_delivered THEN 'completed' ELSE 'processing' END, " +
    "lease_until = CASE WHEN response_delivered THEN NULL ELSE NOW() END, updated_at = NOW() " +
    "WHERE update_id = ? AND status = 'processing' RETURNING update_id"
  ).bind(Number(updateId)).first();
  return Boolean(released?.update_id);
}

export async function isTelegramUpdateProcessed(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  const row = await db.prepare(
    "SELECT update_id FROM mib_telegram_update_receipts " +
    "WHERE update_id = ? AND status IN ('completed', 'ignored')"
  ).bind(Number(updateId)).first();
  return Boolean(row);
}

// Compatibility helpers retained for callers/tests that specifically inspect
// the intentionally ignored-while-busy state.
export async function isIgnoredTelegramUpdate(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  const row = await db.prepare(
    "SELECT update_id FROM mib_telegram_update_receipts WHERE update_id = ? AND status = 'ignored'"
  ).bind(Number(updateId)).first();
  return Boolean(row);
}

export async function recordIgnoredTelegramUpdate(db, updateId) {
  return ignoreTelegramUpdate(db, updateId);
}

export async function pruneIgnoredTelegramUpdates(db, { limit = 5000 } = {}) {
  const safeLimit = Math.max(1, Math.min(20000, Math.trunc(limit) || 5000));
  const result = await db.prepare(
    "WITH expired AS MATERIALIZED (" +
    "SELECT receipt.update_id FROM mib_telegram_update_receipts AS receipt " +
    "WHERE receipt.updated_at < NOW() - INTERVAL '7 days' AND NOT EXISTS (SELECT 1 FROM mib_telegram_update_tasks AS task WHERE task.update_id = receipt.update_id AND task.status IN ('processing', 'prepared', 'delivering')) " +
    "ORDER BY receipt.updated_at ASC LIMIT ?) " +
    "DELETE FROM mib_telegram_update_receipts AS stored USING expired " +
    "WHERE stored.update_id = expired.update_id"
  ).bind(safeLimit).run();
  return Number(result.meta?.changes || 0);
}
