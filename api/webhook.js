import { waitUntil } from "@vercel/functions";
import application from "../src/index.js";
import { getDatabase } from "../src/vercel-runtime.js";

export function toWebRequest(req) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers || {})) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : String(value));
  }

  const host = req.headers?.["x-forwarded-host"] || req.headers?.host || "localhost";
  const protocol = req.headers?.["x-forwarded-proto"] || "https";
  const url = new URL(req.url || "/webhook", `${protocol}://${host}`);

  // Vercel may expose the rewritten destination path to the function.
  // The shared application expects Telegram updates at /webhook.
  if (url.pathname === "/api/webhook") url.pathname = "/webhook";

  let body;
  if (req.method !== "GET" && req.method !== "HEAD" && req.body !== undefined) {
    body = Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === "string"
        ? req.body
        : JSON.stringify(req.body);
  }

  return new Request(url, {
    method: req.method || "GET",
    headers,
    ...(body !== undefined ? { body: body.toString() } : {}),
  });
}

export default async function handler(req, res) {
  // The Agent Core lab must not expose live Telegram or Control API handlers.
  if (process.env.VERCEL_ENV === "preview" && process.env.AGENT_LAB_ENABLED === "1") {
    res.statusCode = 404;
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end("Not Found");
    return;
  }
  try {
    const DB = await getDatabase(process.env);
    const request = toWebRequest(req);
    const response = await application.fetch(request, { ...process.env, DB }, {
      waitUntil,
    });

    res.statusCode = response.status;
    for (const [name, value] of response.headers.entries()) {
      res.setHeader(name, value);
    }
    const body = Buffer.from(await response.arrayBuffer());
    res.end(body);
  } catch (error) {
    console.error("[MIB] Vercel webhook failed:", error);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json; charset=utf-8");
    }
    res.end(JSON.stringify({ ok: false, error: "Internal server error" }));
  }
}
