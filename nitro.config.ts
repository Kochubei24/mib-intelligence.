import { defineConfig } from "nitro";

// This branch-scoped flag is present only in the isolated Vercel Preview.
// GitHub Actions and Production builds keep the complete application route map.
const agentLabPreview = process.env.AGENT_LAB_ENABLED === "1";

const fullRoutes = {
  "/webhook": {
    handler: "./server/webhook.js",
    method: "POST",
    format: "web",
  },
  "/api/webhook": {
    handler: "./api/webhook.js",
    format: "node",
  },
  "/api/health": {
    handler: "./api/health.js",
    format: "node",
  },
  "/api/control/session": {
    handler: "./api/control/session.js",
    format: "node",
  },
  "/api/control/login": {
    handler: "./api/control/login.js",
    format: "node",
  },
  "/api/control/callback": {
    handler: "./api/control/callback.js",
    format: "node",
  },
  "/api/control/communities": {
    handler: "./api/control/communities.js",
    format: "node",
  },
  "/api/control/people": {
    handler: "./api/control/people.js",
    format: "node",
  },
  "/api/control/operations": {
    handler: "./api/control/operations.js",
    format: "node",
  },
  "/api/control/command-replies": {
    handler: "./api/control/command-replies.js",
    format: "node",
  },
  "/api/control/security": {
    handler: "./api/control/security.js",
    format: "node",
  },
  "/api/cron/cleanup-history-jobs": {
    handler: "./server/cleanup-history-jobs.js",
    method: "GET",
    format: "web",
  },
  "/api/cron/recover-history-jobs": {
    handler: "./server/recover-history-jobs.js",
    method: "GET",
    format: "web",
  },
};

const labRoutes = {
  "/api/health": {
    handler: "./api/health.js",
    format: "node",
  },
  "/api/agent-lab": {
    handler: "./server/agent-lab.js",
    method: "POST",
    format: "web",
  },
  "/api/agent-lab/probe": {
    handler: "./server/agent-lab-probe.js",
    method: "GET",
    format: "web",
  },
};

const fullFunctionRules = {
  "/api/health": { maxDuration: 30 },
  "/api/control/session": { maxDuration: 10 },
  "/api/control/login": { maxDuration: 10 },
  "/api/control/callback": { maxDuration: 30 },
  "/api/control/communities": { maxDuration: 45 },
  "/api/control/people": { maxDuration: 20 },
  "/api/control/operations": { maxDuration: 45 },
  "/api/control/command-replies": { maxDuration: 20 },
  "/api/control/security": { maxDuration: 25 },
};

export default defineConfig({
  preset: "vercel",
  modules: agentLabPreview ? [] : ["workflow/nitro"],
  routes: agentLabPreview ? labRoutes : fullRoutes,
  vercel: {
    functions: {
      maxDuration: 300,
      regions: ["fra1"],
    },
    functionRules: agentLabPreview
      ? {
          "/api/health": { maxDuration: 30 },
          "/api/agent-lab": { maxDuration: 60 },
        }
      : fullFunctionRules,
  },
});
