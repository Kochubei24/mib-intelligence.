import { timingSafeEqual } from "node:crypto";
import { getDatabase } from "../src/vercel-runtime.js";
import { runChatModel } from "../src/ai-runtime.js";
import { processChatPersonalityMemory } from "../src/personality-memory.js";

const CHAT_ID = "-1003730904025";
const BATCHES_PER_REQUEST = 2;

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.end(JSON.stringify(body));
}

function queryValue(req, name) {
  const value = req.query?.[name];
  if (typeof value === "string") return value;
  try {
    return new URL(req.url, "https://mib-maintenance.invalid").searchParams.get(name) || "";
  } catch {
    return "";
  }
}

function safeEquals(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

async function readState(db) {
  return db.prepare(
    "SELECT last_processed_message_id::text AS last_processed_message_id, " +
    "needs_processing, updated_at::text AS updated_at " +
    "FROM chat_personality_memory_state WHERE chat_id = ?"
  ).bind(CHAT_ID).first();
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return json(res, 405, { ok: false, error: "method_not_allowed" });
  }

  const expectedKey = process.env.MANUAL_PERSONALITY_RUN_KEY;
  if (!safeEquals(queryValue(req, "key"), expectedKey)) {
    return json(res, 404, { ok: false, error: "not_found" });
  }

  if (!process.env.DATABASE_URL || !process.env.GEMINI_API_KEY) {
    return json(res, 503, { ok: false, error: "runner_not_configured" });
  }

  const snapshotMessageId = String(process.env.PERSONALITY_MEMORY_SNAPSHOT_ID || "");
  if (!/^\\d{1,20}$/.test(snapshotMessageId)) {
    return json(res, 503, { ok: false, error: "snapshot_not_configured" });
  }

  let db;
  try {
    db = await getDatabase(process.env);
    const chat = await db.prepare(
      "SELECT chat.chat_type, authorized.chat_id AS authorized_chat_id " +
      "FROM chats AS chat LEFT JOIN authorized_chats AS authorized " +
      "ON authorized.chat_id = chat.chat_id WHERE chat.chat_id = ?"
    ).bind(CHAT_ID).first();

    if (!chat || !["group", "supergroup"].includes(chat.chat_type) || !chat.authorized_chat_id) {
      return json(res, 409, { ok: false, error: "arc2_not_authorized_in_target_database" });
    }

    const stateBefore = await readState(db);
    const cursorBefore = stateBefore?.last_processed_message_id ?? null;
    const outcomes = [];
    let processedMessages = 0;
    let profilesUpdated = 0;

    for (let index = 0; index < BATCHES_PER_REQUEST; index++) {
      const result = await processChatPersonalityMemory(
        { ...process.env, DB: db },
        CHAT_ID,
        {
          manual: true,
          snapshotMessageId,
          maxModelCalls: 1,
          modelRunner: (modelEnv, input, modelOptions) => runChatModel(
            { ...modelEnv, DB: db },
            input,
            {
              stage: modelOptions?.stage || "personality_memory",
              timeoutMs: modelOptions?.timeoutMs || 20_000,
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

    const stateAfter = await readState(db);
    const cursorAfter = stateAfter?.last_processed_message_id ?? null;
    const reachedSnapshot = cursorAfter != null &&
      BigInt(cursorAfter) >= BigInt(snapshotMessageId);
    const stillPending = stateAfter?.needs_processing === true &&
      !reachedSnapshot;

    const busy = outcomes.some(item => item.skipped === "busy");
    const errored = outcomes.some(item => item.error);
    const retried = outcomes.some(item => item.retry);

    return json(res, busy ? 409 : errored ? 503 : 200, {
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
    return json(res, 503, { ok: false, error: "manual_memory_run_failed" });
  }
}
