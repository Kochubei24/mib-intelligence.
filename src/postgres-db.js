import pg from "pg";
import { attachDatabasePool } from "@vercel/functions";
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
  { version: "030_profile_evidence_reconciliation.sql", url: new URL("../migrations/030_profile_evidence_reconciliation.sql", import.meta.url) },
  { version: "031_participant_interaction_events.sql", url: new URL("../migrations/031_participant_interaction_events.sql", import.meta.url) },
  { version: "032_chat_scoped_memory_migration_cascades.sql", url: new URL("../migrations/032_chat_scoped_memory_migration_cascades.sql", import.meta.url) },
  { version: "033_agent_lab_execution_leases.sql", url: new URL("../migrations/033_agent_lab_execution_leases.sql", import.meta.url), agentLabPreviewOnly: true },
  { version: "034_agent_lab_full_text_search.sql", url: new URL("../migrations/034_agent_lab_full_text_search.sql", import.meta.url), agentLabPreviewOnly: true },
  { version: "035_agent_lab_trigram_search.sql", url: new URL("../migrations/035_agent_lab_trigram_search.sql", import.meta.url), agentLabPreviewOnly: true },
  { version: "036_agent_lab_gemini_dispatcher.sql", url: new URL("../migrations/036_agent_lab_gemini_dispatcher.sql", import.meta.url), agentLabPreviewOnly: true },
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

export function createPostgresDatabase(env = process.env, {
  PoolClass = Pool,
  attachDatabasePoolImpl = attachDatabasePool,
} = {}) {
  const socketPath = env.INSTANCE_CONNECTION_NAME
    ? `/cloudsql/${env.INSTANCE_CONNECTION_NAME}`
    : undefined;
  const configuredStatementTimeout = Number(env.DB_STATEMENT_TIMEOUT_MS || 15_000);
  const statementTimeout = Number.isSafeInteger(configuredStatementTimeout) && configuredStatementTimeout > 0
    ? configuredStatementTimeout
    : 15_000;
  const pool = new PoolClass({
    ...(env.DATABASE_URL
      ? { connectionString: env.DATABASE_URL }
      : {
          host: socketPath || env.DB_HOST || "127.0.0.1",
          port: Number(env.DB_PORT || 5432),
          database: env.DB_NAME || "mib_intelligence",
          user: env.DB_USER,
          password: env.DB_PASS,
        }),
    max: Number(env.DB_POOL_MAX || 5),
    // Close idle connections promptly; Fluid Compute is given this window
    // to let the pool retire them before suspending the function instance.
    idleTimeoutMillis: 5000,
    connectionTimeoutMillis: 10000,
    // Bound server-side query execution so a stalled statement cannot outlive
    // the Vercel invocation or the request's durable processing deadline.
    statement_timeout: statementTimeout,
  });

  if (env.VERCEL === "1" || env.VERCEL_ENV) {
    attachDatabasePoolImpl(pool);
  }

  // Idle clients can fail outside an active query (for example, after a
  // database restart or network partition). Without this listener EventEmitter
  // treats the pool error as uncaught and may terminate the Node.js process.
  pool.on("error", error => {
    const code = typeof error?.code === "string" ? error.code : "unknown";
    const message = typeof error?.message === "string" ? error.message.slice(0, 200) : "Unknown error";
    console.error(`[MIB] PostgreSQL idle client error (${code}): ${message}`);
  });

  return {
    prepare(sql) {
      return new PostgresStatement(pool, sql);
    },
    async transaction(callback) {
      const client = await pool.connect();
      let destroyClient = false;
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
        try {
          await client.query("ROLLBACK");
        } catch {
          // A client whose transaction state cannot be reset must not return
          // to the shared pool. Preserve the original operation error.
          destroyClient = true;
        }
        throw error;
      } finally {
        if (destroyClient) client.release(true);
        else client.release();
      }
    },
    async close() {
      await pool.end();
    },
    pool,
  };
}

export async function initializePostgresDatabase(db, env = process.env) {
  const isProtectedAgentLabPreview =
    env.VERCEL_ENV === "preview" &&
    env.VERCEL_GIT_COMMIT_REF === "feat/agent-core-preview-lab" &&
    env.AGENT_LAB_ENABLED === "1";
  const migrationFiles = [...MIGRATION_ASSETS]
    .filter(migration => !migration.agentLabPreviewOnly || isProtectedAgentLabPreview)
    .sort((left, right) => left.version.localeCompare(right.version));
  const client = await db.pool.connect();
  let destroyClient = false;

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
    try {
      await client.query("ROLLBACK");
    } catch {
      // A failed rollback leaves session state uncertain; discard the client.
      destroyClient = true;
    }
    throw error;
  } finally {
    if (destroyClient) client.release(true);
    else client.release();
  }
}
