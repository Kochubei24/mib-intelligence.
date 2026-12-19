import { defineHandler } from "nitro";
import { getDatabase } from "../src/vercel-runtime.js";
import { pruneExpiredHistoryAnalysisJobs } from "../src/history-analysis-jobs.js";

export default defineHandler(async event => {
  const secret = process.env.CRON_SECRET;
  const authorization = event.req.headers.get("authorization");

  if (!secret || authorization !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const db = await getDatabase(process.env);
    const result = await pruneExpiredHistoryAnalysisJobs(db);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    console.error("[MIB] Scheduled history cleanup failed:", error);
    return Response.json({ ok: false, error: "History cleanup failed" }, { status: 500 });
  }
});
