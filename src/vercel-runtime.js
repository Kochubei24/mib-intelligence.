import { createPostgresDatabase, initializePostgresDatabase } from "./postgres-db.js";

let databasePromise;

export function getDatabase(env = process.env) {
  if (!env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured");
  }

  if (!databasePromise) {
    const db = createPostgresDatabase({
      ...env,
      DB_POOL_MAX: env.DB_POOL_MAX || "1",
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
