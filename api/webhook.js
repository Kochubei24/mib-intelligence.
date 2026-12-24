import { timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import application from "../src/index.js";
import { getDatabase } from "../src/vercel-runtime.js";
import { runChatModel } from "../src/ai-runtime.js";
import { processChatPersonalityMemory } from "../src/personality-memory.js";

const PERSONALITY_CHAT_ID = "-1003730904025";
const PERSONALITY_BATCHES_PER_REQUEST = 2;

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

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.end(JSON.stringify(body));
}

function safeSecretEquals(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function getQueryValue(req, name) {
  const value = req.query?.[name];
  if (typeof value === "string") return value;
  try {
    return new URL(req.url || "/", "https://mib-maintenance.invalid").searchParams.get(name) || "";
  } catch {
    return "";
  }
}

async function readPersonalityState(db) {
  return db.prepare(
    "SELECT last_processed_message_id::text AS last_processed_message_id, " +
    "needs_processing, updated_at::text AS updated_at " +
    "FROM chat_personality_memory_state WHERE chat_id = ?"
  ).bind(PERSONALITY_CHAT_ID).first();
}

async function runManualPersonalityMemory(req, res) {
  const expectedKey = process.env.MANUAL_PERSONALITY_RUN_KEY;
  if (!safeSecretEquals(getQueryValue(req, "key"), expectedKey)) {
    return sendJson(res, 404, { ok: false, error: "not_found" });
  }

  if (!process.env.DATABASE_URL || !process.env.GEMINI_API_KEY) {
    return sendJson(res, 503, { ok: false, error: "runner_not_configured" });
  }

  const snapshotMessageId = String(process.env.PERSONALITY_MEMORY_SNAPSHOT_ID || "");
  if (!/^\d{1,20}$/.test(snapshotMessageId)) {
    return sendJson(res, 503, { ok: false, error: "snapshot_not_configured" });
  }

  try {
    const db = await getDatabase(process.env);
    const chat = await db.prepare(
      "SELECT chat.chat_type, authorized.chat_id AS authorized_chat_id " +
      "FROM chats AS chat LEFT JOIN authorized_chats AS authorized " +
      "ON authorized.chat_id = chat.chat_id WHERE chat.chat_id = ?"
    ).bind(PERSONALITY_CHAT_ID).first();

    if (!chat || !["group", "supergroup"].includes(chat.chat_type) || !chat.authorized_chat_id) {
      return sendJson(res, 409, { ok: false, error: "arc2_not_authorized_in_target_database" });
    }

    const stateBefore = await readPersonalityState(db);
    const cursorBefore = stateBefore?.last_processed_message_id ?? null;
    const outcomes = [];
    let processedMessages = 0;
    let profilesUpdated = 0;

    for (let index = 0; index < PERSONALITY_BATCHES_PER_REQUEST; index++) {
      const result = await processChatPersonalityMemory(
        { ...process.env, DB: db },
        PERSONALITY_CHAT_ID,
        {
          manual: true,
          snapshotMessageId,
          maxModelCalls: 2,
          deadlineAt: Date.now() + 26_000,
          modelRunner: (modelEnv, input, modelOptions) => runChatModel(
            { ...modelEnv, DB: db },
            input,
            {
              stage: modelOptions?.stage || "personality_memory",
              timeoutMs: Math.max(1, Math.min(modelOptions?.timeoutMs || 12_000, 12_000)),
            },
          ),
        },
      );

      outcomes.push({
        processed: Number(result?.processed || 0),
        profilesUpdated: Number(result?.profilesUpdated || 0),
        advanced: result?.advanced === true,
        skipped: result?.skipped || null,
        retry: result?.retry === true,
        error: result?.error === true,
        reason: result?.reason || null,
      });

      processedMessages += Number(result?.processed || 0);
      profilesUpdated += Number(result?.profilesUpdated || 0);
      if (result?.error || result?.skipped || result?.retry || !result?.processed) break;
    }

    const stateAfter = await readPersonalityState(db);
    const cursorAfter = stateAfter?.last_processed_message_id ?? null;
    const reachedSnapshot = cursorAfter != null && BigInt(cursorAfter) >= BigInt(snapshotMessageId);
    const stillPending = stateAfter?.needs_processing === true && !reachedSnapshot;
    const busy = outcomes.some(item => item.skipped === "busy");
    const errored = outcomes.some(item => item.error);

    return sendJson(res, busy ? 409 : errored ? 503 : 200, {
      ok: !errored,
      chat: "Arc2",
      snapshotMessageId,
      cursorBefore,
      cursorAfter,
      processedMessages,
      profilesUpdated,
      batches: outcomes.length,
      outcomes,
      stillPending,
      reachedSnapshot,
    });
  } catch (error) {
    console.error("[MIB] Manual Arc2 personality memory run failed:", error);
    return sendJson(res, 503, { ok: false, error: "manual_memory_run_failed" });
  }
}

export default async function handler(req, res) {
  if (req.method === "GET" && getQueryValue(req, "key")) {
    return runManualPersonalityMemory(req, res);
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
