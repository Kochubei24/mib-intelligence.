import pg from "pg";

const { Pool } = pg;

function toPostgresSql(sql) {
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

export function createPostgresDatabase(env = process.env) {
  const socketPath = env.INSTANCE_CONNECTION_NAME
    ? `/cloudsql/${env.INSTANCE_CONNECTION_NAME}`
    : undefined;
  const pool = new Pool({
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
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });

  return {
    prepare(sql) {
      return new PostgresStatement(pool, sql);
    },
    async close() {
      await pool.end();
    },
    pool,
  };
}

export async function initializePostgresDatabase(db) {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS chats (
        chat_id BIGINT PRIMARY KEY,
        chat_type TEXT NOT NULL,
        title TEXT,
        username TEXT,
        first_seen_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
        updated_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      );
      CREATE TABLE IF NOT EXISTS users (
        user_id BIGINT PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        first_seen_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
        updated_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      );
      CREATE TABLE IF NOT EXISTS messages (
        message_id BIGINT NOT NULL,
        chat_id BIGINT NOT NULL REFERENCES chats(chat_id),
        user_id BIGINT REFERENCES users(user_id),
        message_date TEXT NOT NULL,
        edited_at TEXT,
        text TEXT,
        content_type TEXT NOT NULL DEFAULT 'text',
        reply_to_message_id BIGINT,
        is_edited SMALLINT NOT NULL DEFAULT 0,
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_chat_date ON messages(chat_id, message_date);
      CREATE INDEX IF NOT EXISTS idx_messages_user_date ON messages(user_id, message_date);
      CREATE TABLE IF NOT EXISTS authorized_users (
        user_id BIGINT PRIMARY KEY,
        authorized_by BIGINT NOT NULL,
        authorized_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      );
      CREATE TABLE IF NOT EXISTS authorized_chats (
        chat_id BIGINT PRIMARY KEY,
        chat_type TEXT NOT NULL CHECK (chat_type IN ('group', 'supergroup')),
        title TEXT,
        authorized_by BIGINT NOT NULL,
        authorized_at TEXT NOT NULL DEFAULT (to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      );
      CREATE TABLE IF NOT EXISTS bot_messages (
        chat_id BIGINT NOT NULL,
        message_id BIGINT NOT NULL,
        message_date TEXT NOT NULL,
        text TEXT NOT NULL,
        reply_to_message_id BIGINT,
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_messages_chat_date ON bot_messages(chat_id, message_date);
      CREATE TABLE IF NOT EXISTS mib_processing_lock (
        id BIGINT PRIMARY KEY CHECK (id = 1),
        token TEXT NOT NULL,
        lease_until BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS langsearch_control (
        id BIGINT PRIMARY KEY CHECK (id = 1),
        next_allowed_at BIGINT NOT NULL DEFAULT 0,
        lease_until BIGINT NOT NULL DEFAULT 0,
        blocked_until BIGINT NOT NULL DEFAULT 0,
        blocked_reason TEXT,
        usage_date TEXT,
        input_tokens BIGINT NOT NULL DEFAULT 0,
        output_tokens BIGINT NOT NULL DEFAULT 0
      );
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
