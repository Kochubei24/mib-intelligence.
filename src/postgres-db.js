import pg from "pg";
import { readFile } from "node:fs/promises";

const { Pool } = pg;

export const MIGRATION_ASSETS = [
  { version: "001_postgres.sql", url: new URL("../migrations/001_postgres.sql", import.meta.url) },
  { version: "002_text_only_memory.sql", url: new URL("../migrations/002_text_only_memory.sql", import.meta.url) },
  { version: "003_thematic_memory_worker.sql", url: new URL("../migrations/003_thematic_memory_worker.sql", import.meta.url) },
  { version: "004_history_analysis_jobs.sql", url: new URL("../migrations/004_history_analysis_jobs.sql", import.meta.url) },
  { version: "005_history_analysis_delivery.sql", url: new URL("../migrations/005_history_analysis_delivery.sql", import.meta.url) },
  { version: "006_history_analysis_failure_notifications.sql", url: new URL("../migrations/006_history_analysis_failure_notifications.sql", import.meta.url) },
  { version: "007_history_workflow_start_retries.sql", url: new URL("../migrations/007_history_workflow_start_retries.sql", import.meta.url) },
  { version: "008_history_analysis_processing_lock.sql", url: new URL("../migrations/008_history_analysis_processing_lock.sql", import.meta.url) },
  { version: "009_ignored_telegram_updates.sql", url: new URL("../migrations/009_ignored_telegram_updates.sql", import.meta.url) },
  { version: "010_telegram_update_receipts.sql", url: new URL("../migrations/010_telegram_update_receipts.sql", import.meta.url) },
  { version: "011_pending_thematic_memory.sql", url: new URL("../migrations/011_pending_thematic_memory.sql", import.meta.url) },
  { version: "012_telegram_response_delivery.sql", url: new URL("../migrations/012_telegram_response_delivery.sql", import.meta.url) },
  { version: "013_history_notification_delivery.sql", url: new URL("../migrations/013_history_notification_delivery.sql", import.meta.url) },
  { version: "014_telegram_update_tasks.sql", url: new URL("../migrations/014_telegram_update_tasks.sql", import.meta.url) },
  { version: "015_telegram_delivery_retry_schedule.sql", url: new URL("../migrations/015_telegram_delivery_retry_schedule.sql", import.meta.url) },
  { version: "016_history_analysis_execution_generation.sql", url: new URL("../migrations/016_history_analysis_execution_generation.sql", import.meta.url) },
  { version: "017_absolute_request_deadlines.sql", url: new URL("../migrations/017_absolute_request_deadlines.sql", import.meta.url) },
  { version: "018_personality_memory.sql", url: new URL("../migrations/018_personality_memory.sql", import.meta.url) },
  { version: "019_telegram_delivery_and_chat_migration.sql", url: new URL("../migrations/019_telegram_delivery_and_chat_migration.sql", import.meta.url) },
  { version: "020_control_center_community_controls.sql", url: new URL("../migrations/020_control_center_community_controls.sql", import.meta.url) },
  { version: "021_control_center_operations_journal.sql", url: new URL("../migrations/021_control_center_operations_journal.sql", import.meta.url) },
  { version: "022_command_reply_templates.sql", url: new URL("../migrations/022_command_reply_templates.sql", import.meta.url) },
  { version: "023_control_center_security_settings.sql", url: new URL("../migrations/023_control_center_security_settings.sql", import.meta.url) },
  { version: "024_personality_profile_revisions.sql", url: new URL("../migrations/024_personality_profile_revisions.sql", import.meta.url) },
  { version: "025_daily_learning.sql", url: new URL("../migrations/025_daily_learning.sql", import.meta.url) },
  { version: "026_manual_memory_learning.sql", url: new URL("../migrations/026_manual_memory_learning.sql", import.meta.url) },
  { version: "027_per_community_slash_commands.sql", url: new URL("../migrations/027_per_community_slash_commands.sql", import.meta.url) },
  { version: "028_history_analysis_topic_catalog.sql", url: new URL("../migrations/028_history_analysis_topic_catalog.sql", import.meta.url) },
  { version: "029_history_analysis_topic_selections.sql", url: new URL("../migrations/029_history_analysis_topic_selections.sql", import.meta.url) },
  { version: "030_gemini_request_gate.sql", url: new URL("../migrations/030_gemini_request_gate.sql", import.meta.url) },
  { version: "031_notify_creator_on_history_workflow_start_failure.sql", url: new URL("../migrations/031_notify_creator_on_history_workflow_start_failure.sql", import.meta.url) },
];

export function toPostgresSql(sql) {
  let index = 0;
  let query = String(sql).replace(/\?/g, () => `$${++index}`);
  query = query.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i, "INSERT INTO ");
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i.test(String(sql))) {
    query = query.replace(/;?\s*$/, " ON CONFLICT DO NOTHING");
  }
  query = query.replace(
    /strftime\('%Y-%m-%dT%H:%M:%fZ',\s*'now'\)/gi,
    "to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
  );
  query = query.replace(/\bINTEGER\s+PRIMARY\s+KEY\b/gi, "BIGINT PRIMARY KEY");
  return query;
}

class PostgresStatement {
  constructor(pool, sql) {
    this.pool = pool;
    this.sql = sql;
    this.params = [];
  }

  bind(...params) {
    this.params = params;
    return this;
  }

  async first(columnName) {
    const result = await this.pool.query(toPostgresSql(this.sql), this.params);
    const row = result.rows[0] || null;
    return columnName && row ? row[columnName] ?? null : row;
  }

  async all() {
    const result = await this.pool.query(toPostgresSql(this.sql), this.params);
    return { success: true, results: result.rows, meta: { changes: result.rowCount || 0 } };
  }

  async run() {
    const result = await this.pool.query(toPostgresSql(this.sql), this.params);
    return { success: true, meta: { changes: result.rowCount || 0 } };
  }
}

const NODE_POSTGRES_SSLMODE_ALIASES = new Set(["prefer", "require", "verify-ca"]);

/**
 * node-postgres currently treats these modes as aliases for verify-full, but
 * pg-connection-string warns that a future major release will switch them to
 * weaker libpq semantics. Make today's certificate-and-hostname verification
 * explicit without changing unrelated connection-string parameters.
 *
 * Respect an explicit uselibpqcompat=true setting, where the caller has opted
 * into libpq SSL semantics rather than node-postgres' current defaults.
 */
export function normalizePostgresConnectionString(connectionString) {
  if (typeof connectionString !== "string" || connectionString.length === 0) {
    return connectionString;
  }

  let url;
  try {
    url = new URL(connectionString);
  } catch {
    return connectionString;
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return connectionString;
  }

  if (url.searchParams.get("uselibpqcompat")?.toLowerCase() === "true") {
    return connectionString;
  }

  const sslModes = url.searchParams.getAll("sslmode");
  if (!sslModes.some(mode => NODE_POSTGRES_SSLMODE_ALIASES.has(mode.toLowerCase()))) {
    return connectionString;
  }

  url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}

export function createPostgresDatabase(env = process.env) {
  const socketPath = env.INSTANCE_CONNECTION_NAME
    ? `/cloudsql/${env.INSTANCE_CONNECTION_NAME}`
    : undefined;
  const configuredStatementTimeout = Number(env.DB_STATEMENT_TIMEOUT_MS || 15_000);
  const statementTimeout = Number.isSafeInteger(configuredStatementTimeout) && configuredStatementTimeout > 0
    ? configuredStatementTimeout
    : 15_000;
  const pool = new Pool({
    ...(env.DATABASE_URL
      ? { connectionString: normalizePostgresConnectionString(env.DATABASE_URL) }
      : {
          host: socketPath || env.DB_HOST || "127.0.0.1",
          port: Number(env.DB_PORT || 5432),
          database: env.DB_NAME || "mib_intelligence",
          user: env.DB_USER,
          password: env.DB_PASS,
        }),
    max: Number(env.DB_POOL_MAX || 5),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    // Bound server-side query execution so a stalled statement cannot outlive
    // the Vercel invocation or the request's durable processing deadline.
    statement_timeout: statementTimeout,
  });

  return {
    prepare(sql) {
      return new PostgresStatement(pool, sql);
    },
    async transaction(callback) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const transaction = {
          prepare(sql) {
            return new PostgresStatement(client, sql);
          },
        };
        const result = await callback(transaction);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
    pool,
  };
}

export async function initializePostgresDatabase(db) {
  const migrationFiles = [...MIGRATION_ASSETS]
    .sort((left, right) => left.version.localeCompare(right.version));
  const client = await db.pool.connect();

  try {
    await client.query("BEGIN");
    // Serialize cold starts so two Vercel instances cannot apply the same migration.
    await client.query("SELECT pg_advisory_xact_lock(734921806251::bigint)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    for (const migration of migrationFiles) {
      const version = migration.version;
      const applied = await client.query(
        "SELECT version FROM schema_migrations WHERE version = $1",
        [version],
      );
      if (applied.rowCount) {
        console.info("[MIB] Database migration already applied:", version);
        continue;
      }

      console.info("[MIB] Applying database migration:", version);
      const sql = await readFile(migration.url, "utf8");
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (version) VALUES ($1)",
        [version],
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
