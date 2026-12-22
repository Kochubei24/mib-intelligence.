import { createPostgresDatabase, initializePostgresDatabase } from "./postgres-db.js";

export function getPostgresPoolMax(env = {}) {
  const configured = Number(env.DB_POOL_MAX || 1);
  const configuredMax = Number.isSafeInteger(configured) && configured > 0 ? configured : 1;
  const isProtectedAgentLabPreview =
    env.VERCEL_ENV === "preview" && env.AGENT_LAB_ENABLED === "1";
  return isProtectedAgentLabPreview ? Math.max(2, configuredMax) : configuredMax;
}

export function createDatabaseAccessor({
  createDatabaseImpl = createPostgresDatabase,
  initializeDatabaseImpl = initializePostgresDatabase,
} = {}) {
  let databasePromise;

  return function getDatabase(env = process.env) {
    if (!env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not configured");
    }

    if (!databasePromise) {
      const db = createDatabaseImpl({
        ...env,
        DB_POOL_MAX: String(getPostgresPoolMax(env)),
      });
      let pending;
      pending = Promise.resolve()
        .then(() => initializeDatabaseImpl(db, env))
        .then(() => db)
        .catch(async error => {
          // Do not create a replacement pool while the failed pool is still
          // draining its clients. Clear only this initialization attempt.
          await db.close().catch(() => {});
          if (databasePromise === pending) databasePromise = null;
          throw error;
        });
      databasePromise = pending;
    }

    return databasePromise;
  };
}

export const getDatabase = createDatabaseAccessor();
