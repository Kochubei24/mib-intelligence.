import { createPostgresDatabase, toPostgresSql } from "./postgres-db.js";

const LAB_BRANCH = "feat/gemini-high-lab";
let databasePromise;

export function createReadOnlyAdapter(pool) {
  async function execute(sql, params) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const result = await client.query(toPostgresSql(sql), params);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    prepare(sql) {
      let params = [];
      const statement = {
        bind(...values) {
          params = values;
          return statement;
        },
        async first(columnName) {
          const result = await execute(sql, params);
          const row = result.rows[0] || null;
          return columnName && row ? row[columnName] ?? null : row;
        },
        async all() {
          const result = await execute(sql, params);
          return {
            success: true,
            results: result.rows,
            meta: { changes: 0 },
          };
        },
        async run() {
          throw new Error("Database writes are disabled in the Gemini lab.");
        },
      };
      return statement;
    },
    async transaction() {
      throw new Error("Database transactions that can write are disabled in the Gemini lab.");
    },
    async close() {
      await pool.end();
    },
  };
}

export function createReadOnlyLabDatabase(env = process.env) {
  if (!env.DATABASE_URL) throw new Error("Arc2 database is not configured.");
  const pg = createPostgresDatabase({
    ...env,
    DB_POOL_MAX: "1",
    DB_STATEMENT_TIMEOUT_MS: String(env.DB_STATEMENT_TIMEOUT_MS || 45_000),
  });
  return createReadOnlyAdapter(pg.pool);
}

export function createReadOnlyLabDatabaseAccessor({
  createDatabase = createReadOnlyLabDatabase,
} = {}) {
  let pending;
  return async function getReadOnlyLabDatabase(env = process.env) {
    if (
      env.VERCEL_ENV !== "preview" ||
      env.VERCEL_GIT_COMMIT_REF !== LAB_BRANCH ||
      env.AGENT_LAB_ENABLED !== "1" ||
      env.DB_READ_ONLY !== "1"
    ) {
      throw new Error("Read-only Arc2 access is available only in the protected Gemini lab Preview.");
    }

    if (!pending) {
      const database = createDatabase(env);
      pending = Promise.resolve(database)
        .then(async db => {
          const setting = await db.prepare(
            "SELECT current_setting('transaction_read_only') AS read_only"
          ).first("read_only");
          if (setting !== "on") {
            await db.close().catch(() => {});
            throw new Error("The Arc2 lab database did not enter read-only mode.");
          }
          return db;
        })
        .catch(error => {
          pending = null;
          throw error;
        });
    }

    return pending;
  };
}

export const getReadOnlyLabDatabase = createReadOnlyLabDatabaseAccessor();
