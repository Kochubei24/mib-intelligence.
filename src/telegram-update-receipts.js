export function isValidTelegramUpdateId(updateId) {
  const value = Number(updateId);
  return Number.isSafeInteger(value) && value >= 0;
}

export async function isIgnoredTelegramUpdate(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  const row = await db.prepare(
    "SELECT update_id FROM mib_ignored_telegram_updates WHERE update_id = ?"
  ).bind(Number(updateId)).first();
  return Boolean(row);
}

export async function recordIgnoredTelegramUpdate(db, updateId) {
  if (!isValidTelegramUpdateId(updateId)) return false;
  await db.prepare(
    "INSERT INTO mib_ignored_telegram_updates (update_id) VALUES (?) ON CONFLICT(update_id) DO NOTHING"
  ).bind(Number(updateId)).run();
  return true;
}

export async function pruneIgnoredTelegramUpdates(db, { limit = 5000 } = {}) {
  const safeLimit = Math.max(1, Math.min(20000, Math.trunc(limit) || 5000));
  const result = await db.prepare(
    "WITH expired AS MATERIALIZED (" +
    "SELECT update_id FROM mib_ignored_telegram_updates " +
    "WHERE created_at < NOW() - INTERVAL '7 days' " +
    "ORDER BY created_at ASC LIMIT ?) " +
    "DELETE FROM mib_ignored_telegram_updates AS stored USING expired " +
    "WHERE stored.update_id = expired.update_id"
  ).bind(safeLimit).run();
  return Number(result.meta?.changes || 0);
}
