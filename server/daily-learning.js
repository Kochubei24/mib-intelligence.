import { defineHandler } from "nitro";
import { getDatabase } from "../src/vercel-runtime.js";
import { getKyivDateKey } from "../src/daily-learning-time.js";
import { startDailyLearningWorkflow } from "../src/daily-learning-workflow.js";

export default defineHandler(async event => {
  if (event.req.method !== "GET") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  }

  const secret = process.env.CRON_SECRET;
  const authorization = event.req.headers.get("authorization");
  if (!secret || authorization !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const db = await getDatabase(process.env);
    const learningDate = getKyivDateKey();
    const result = await startDailyLearningWorkflow(db, learningDate);
    return Response.json({ ok: true, learningDate, ...result });
  } catch (error) {
    console.error("[MIB] Could not start daily learning:", error);
    return Response.json({ ok: false, error: "Daily learning could not be started" }, { status: 500 });
  }
});
