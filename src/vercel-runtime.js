import { createPostgresDatabase, initializePostgresDatabase } from "./postgres-db.js";

let databasePromise;
let geminiRequestGateDatabase;

export async function getGeminiRequestGateDatabase(env = process.env) {
  // Ensure migrations (including the queue-slot table) are ready before the
  // independent lock pool begins using the schema.
  await getDatabase(env);

  if (!geminiRequestGateDatabase) {
    // Keep the provider lock on its own one-connection pool. The application
    // pool remains available for saving Telegram messages during inference.
    geminiRequestGateDatabase = createPostgresDatabase({
      ...env,
      DB_POOL_MAX: "1",
    });
  }

  return geminiRequestGateDatabase;
}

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
