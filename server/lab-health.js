import { defineHandler } from "nitro";

export default defineHandler(async event => {
  const env = process.env;
  if (
    env.VERCEL_ENV !== "preview" ||
    env.VERCEL_GIT_COMMIT_REF !== "feat/gemini-high-lab" ||
    env.AGENT_LAB_ENABLED !== "1"
  ) {
    return new Response(JSON.stringify({ ok: false, error: "not_found" }), {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  return new Response(JSON.stringify({
    ok: true,
    service: "MIB Gemini Lab",
    status: "ready",
    provider: "Gemini",
    reasoningEffort: "high",
  }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
});
