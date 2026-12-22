import { createPostgresDatabase, initializePostgresDatabase } from "./postgres-db.js";

let databasePromise;

export function getPostgresPoolMax(env = {}) {
  const configured = Number(env.DB_POOL_MAX || 1);
  const configuredMax = Number.isSafeInteger(configured) && configured > 0 ? configured : 1;
  const isProtectedAgentLabPreview =
    env.VERCEL_ENV === "preview" && env.AGENT_LAB_ENABLED === "1";
  return isProtectedAgentLabPreview ? Math.max(2, configuredMax) : configuredMax;
}

export function getDatabase(env = process.env) {
  if (!env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured");
  }

  if (!databasePromise) {
    const db = createPostgresDatabase({
      ...env,
      DB_POOL_MAX: String(getPostgresPoolMax(env)),
    });
    databasePromise = initializePostgresDatabase(db)
      .then(() => db)
      .catch(async error => {
        databasePromise = null;
        await db.close().catch(() => {});
        throw error;
      });
  }

  return databasePromise;
}
