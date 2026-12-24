import { defineConfig } from "nitro";

export default defineConfig({
  preset: "vercel",
  modules: ["workflow/nitro"],
  routes: {
    "/webhook": {
      handler: "./server/webhook.js",
      method: "POST",
      format: "web",
    },
    "/api/webhook": {
      handler: "./handlers/api/webhook.js",
      format: "node",
    },
    "/api/health": {
      handler: "./handlers/api/health.js",
      format: "node",
    },
    "/api/control/session": {
      handler: "./handlers/api/control/session.js",
      format: "node",
    },
    "/api/control/login": {
      handler: "./handlers/api/control/login.js",
      format: "node",
    },
    "/api/control/callback": {
      handler: "./handlers/api/control/callback.js",
      format: "node",
    },
    "/api/control/communities": {
      handler: "./handlers/api/control/communities.js",
      format: "node",
    },
    "/api/control/people": {
      handler: "./handlers/api/control/people.js",
      format: "node",
    },
    "/api/control/operations": {
      handler: "./handlers/api/control/operations.js",
      format: "node",
    },
    "/api/control/command-replies": {
      handler: "./handlers/api/control/command-replies.js",
      format: "node",
    },
    "/api/control/security": {
      handler: "./handlers/api/control/security.js",
      format: "node",
    },
    "/api/control/chat": {
      handler: "./handlers/api/control/chat.js",
      format: "node",
    },
    "/api/control/chat-media-file": {
      handler: "./handlers/api/control/chat-media-file.js",
      format: "node",
    },
    "/api/control/chat-media-send": {
      handler: "./handlers/api/control/chat-media-send.js",
      format: "node",
    },
    "/api/control/chat-reaction": {
      handler: "./handlers/api/control/chat-reaction.js",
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
  },
  vercel: {
    functions: {
      maxDuration: 300,
      regions: ["fra1"],
    },
    functionRules: {
      "/api/health": { maxDuration: 30 },
      "/api/control/session": { maxDuration: 10 },
      "/api/control/login": { maxDuration: 10 },
      "/api/control/callback": { maxDuration: 30 },
      "/api/control/communities": { maxDuration: 45 },
      "/api/control/people": { maxDuration: 20 },
      "/api/control/operations": { maxDuration: 45 },
      "/api/control/command-replies": { maxDuration: 20 },
      "/api/control/security": { maxDuration: 25 },
      "/api/control/chat-reaction": { maxDuration: 20 },
    },
  },
});
