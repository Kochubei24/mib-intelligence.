import { getDatabase } from "../../src/vercel-runtime.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("allow", "GET");
    res.end("Method Not Allowed");
    return;
  }

  try {
    const db = await getDatabase(process.env);
    await db.prepare("SELECT 1 AS ok").first();
    res.statusCode = 200;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: true, service: "MIB Intelligence", status: "running" }));
  } catch (error) {
    console.error("[MIB] Health check failed:", error);
    res.statusCode = 503;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: false, service: "MIB Intelligence", status: "unavailable" }));
  }
}
