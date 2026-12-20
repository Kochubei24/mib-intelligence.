export async function pruneMibOperationEvents(db, {
  limit = 5000,
  retentionDays = 180,
} = {}) {
  const safeLimit = Math.max(1, Math.min(20_000, Math.trunc(Number(limit)) || 5000));
  const safeRetentionDays = Math.max(30, Math.min(365, Math.trunc(Number(retentionDays)) || 180));
  const result = await db.prepare(
    "WITH expired AS MATERIALIZED (" +
    "SELECT id FROM mib_operation_events " +
    "WHERE created_at < NOW() - (? * INTERVAL '1 day') " +
    "ORDER BY created_at ASC, id ASC LIMIT ?) " +
    "DELETE FROM mib_operation_events AS event USING expired " +
    "WHERE event.id = expired.id"
  ).bind(safeRetentionDays, safeLimit).run();
  return Number(result.meta?.changes || 0);
}
