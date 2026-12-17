import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import application from "./index.js";
import { createPostgresDatabase, initializePostgresDatabase } from "./postgres-db.js";

export async function startCloudRunServer(env = process.env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.WEBHOOK_SECRET || !env.CREATOR_TELEGRAM_ID) {
    throw new Error("Required Telegram and creator secrets are not configured");
  }
  if (!env.ZAI_API_KEY || !env.GEMINI_API_KEY) {
    throw new Error("Both ZAI_API_KEY and GEMINI_API_KEY must be configured");
  }
  if (!env.LANGSEARCH_API_KEY) {
    console.warn("[MIB] LANGSEARCH_API_KEY is not configured; web search will be unavailable.");
  }

  const DB = createPostgresDatabase(env);
  await initializePostgresDatabase(DB);
  const runtimeEnv = { ...env, DB };

  const server = createServer(async (incoming, outgoing) => {
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = new Headers();
      const hopByHopHeaders = new Set([
        "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
        "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",
      ]);
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        const name = incoming.rawHeaders[i];
        if (!hopByHopHeaders.has(name.toLowerCase())) {
          headers.append(name, incoming.rawHeaders[i + 1]);
        }
      }
      const request = new Request(`http://${incoming.headers.host || "localhost"}${incoming.url || "/"}`, {
        method: incoming.method,
        headers,
        ...(body && incoming.method !== "GET" && incoming.method !== "HEAD" ? { body } : {}),
      });
      const context = { waitUntil(promise) { Promise.resolve(promise).catch(error => console.error("[MIB] Background task failed:", error)); } };
      const response = await application.fetch(request, runtimeEnv, context);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      if (response.body) {
        for await (const chunk of response.body) outgoing.write(Buffer.from(chunk));
      }
      outgoing.end();
    } catch (error) {
      console.error("[MIB] HTTP request failed:", error);
      if (!outgoing.headersSent) outgoing.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      outgoing.end(JSON.stringify({ ok: false, error: "Internal server error" }));
    }
  });

  const port = Number(env.PORT ?? 8080);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", resolve);
  });
  console.info(`[MIB] Cloud Run server listening on port ${port}`);

  const shutdown = async signal => {
    console.info(`[MIB] Received ${signal}; shutting down.`);
    server.close(async () => {
      await DB.close();
      process.exit(0);
    });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  return { server, DB };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startCloudRunServer().catch(error => {
    console.error("[MIB] Cloud Run startup failed:", error);
    process.exit(1);
  });
}
