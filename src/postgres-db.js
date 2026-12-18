import pg from "pg";
import { readFile } from "node:fs/promises";

const { Pool } = pg;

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
  const schema = await readFile(new URL("../migrations/001_postgres.sql", import.meta.url), "utf8");
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(schema);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
