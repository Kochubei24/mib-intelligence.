import { defineConfig } from "nitro";

export default defineConfig({
  preset: "vercel",
  modules: ["workflow/nitro"],
  routes: {
    "/api/webhook": {
      handler: "./api/webhook.js",
      format: "node",
    },
    "/api/health": {
      handler: "./api/health.js",
      format: "node",
    },
  },
  vercel: {
    functions: {
      maxDuration: 300,
      regions: ["fra1"],
      includeFiles: "migrations/**/*.sql",
    },
    functionRules: {
      "/api/health": {
        maxDuration: 30,
      },
    },
  },
});
