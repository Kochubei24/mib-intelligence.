import { defineConfig } from "nitro";

export default defineConfig({
  preset: "vercel",
  modules: ["workflow/nitro"],
  // The Agent Lab Preview deliberately exposes only its health check and
  // isolated Agent Core endpoint. Telegram, Control Center, and cron routes
  // are excluded here so the lab stays below the Vercel Hobby function cap.
  routes: {
    "/api/health": {
      handler: "./api/health.js",
      format: "node",
    },
    "/api/agent-lab": {
      handler: "./server/agent-lab.js",
      method: "POST",
      format: "web",
    },
  },
  vercel: {
    functions: {
      maxDuration: 300,
      regions: ["fra1"],
    },
    functionRules: {
      "/api/health": { maxDuration: 30 },
      "/api/agent-lab": { maxDuration: 60 },
    },
  },
});
