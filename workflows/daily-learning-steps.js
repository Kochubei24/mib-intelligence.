import { getDatabase } from "../src/vercel-runtime.js";
import { processChatMemory } from "../src/thematic-memory.js";
import { processChatPersonalityMemory } from "../src/personality-memory.js";

async function getDailyRun(db, learningDate) {
  return db.prepare(
    "SELECT learning_date::text AS learning_date, workflow_run_id, status, " +
    "snapshot_at, deadline_at, started_at " +
    "FROM daily_learning_runs WHERE learning_date = ?::date"
  ).bind(learningDate).first();
}

export async function beginDailyLearningRunStep(learningDate, startAtMs, deadlineAtMs) {
  "use step";
  const db = await getDatabase(process.env);
  const run = await getDailyRun(db, learningDate);
  if (!run) throw new Error("Daily learning run was not registered");
  if (["completed", "partial", "missed"].includes(run.status)) {
    return { started: false, status: run.status };
  }
  if (run.snapshot_at) return { started: true, alreadyPrepared: true };

  if (Date.now() >= deadlineAtMs) {
    await db.prepare(
      "UPDATE daily_learning_runs SET status = 'missed', completed_at = NOW(), " +
      "last_error = 'workflow_started_after_learning_window', updated_at = NOW() " +
      "WHERE learning_date = ?::date AND snapshot_at IS NULL AND status = 'scheduled'"
    ).bind(learningDate).run();
    return { started: false, status: "missed" };
  }

  const snapshotAt = new Date(startAtMs);
  await db.transaction(async tx => {
    const current = await getDailyRun(tx, learningDate);
    if (!current) throw new Error("Daily learning run disappeared before snapshot");
    if (current.snapshot_at || ["completed", "partial", "missed"].includes(current.status)) return;

    // Capture one immutable message-ID boundary for every currently authorised group.
    // Messages received from 05:00 onward remain queued for tomorrow's learning cycle.
    await tx.prepare(
      "INSERT INTO daily_learning_chat_snapshots (learning_date, chat_id, max_message_id) " +
      "SELECT ?::date, authorized.chat_id, COALESCE(MAX(message.message_id), 0) " +
      "FROM authorized_chats AS authorized " +
      "JOIN chats AS chat ON chat.chat_id = authorized.chat_id " +
      "LEFT JOIN messages AS message ON message.chat_id = authorized.chat_id " +
      "AND message.message_date < ?::timestamptz " +
      "WHERE chat.chat_type IN ('group', 'supergroup') " +
      "GROUP BY authorized.chat_id " +
      "ON CONFLICT(learning_date, chat_id) DO NOTHING"
    ).bind(learningDate, snapshotAt).run();

    await tx.prepare(
      "UPDATE daily_learning_runs SET status = 'running', snapshot_at = ?, deadline_at = ?, " +
      "started_at = NOW(), updated_at = NOW() " +
      "WHERE learning_date = ?::date AND snapshot_at IS NULL"
    ).bind(snapshotAt, new Date(deadlineAtMs), learningDate).run();
  });

  const refreshed = await getDailyRun(db, learningDate);
  return {
    started: refreshed?.status === "running",
    snapshotAt: refreshed?.snapshot_at || snapshotAt,
  };
}

export async function getNextDailyLearningWorkStep(learningDate) {
  "use step";
  const db = await getDatabase(process.env);
  const run = await getDailyRun(db, learningDate);
  if (!run || run.status !== "running") {
    return { done: true, status: run?.status || "missing" };
  }
  const deadlineAt = run.deadline_at ? new Date(run.deadline_at).getTime() : Number.NaN;

  // Finish the profile pass across all groups before starting the topical-memory pass.
  const next = await db.prepare(
    "SELECT chat_id, " +
    "CASE WHEN personality_complete = FALSE THEN 'personality' ELSE 'thematic' END AS stage " +
    "FROM daily_learning_chat_snapshots " +
    "WHERE learning_date = ?::date AND (personality_complete = FALSE OR thematic_complete = FALSE) " +
    "ORDER BY CASE WHEN personality_complete = FALSE THEN 0 ELSE 1 END, chat_id ASC LIMIT 1"
  ).bind(learningDate).first();

  if (!next) return { done: true };
  if (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt - 2_000) {
    return { done: false, deadlineReached: true };
  }
  return { done: false, chatId: String(next.chat_id), stage: next.stage };
}

export async function processDailyLearningWorkStep(learningDate, chatId, stage, deadlineAtMs) {
  "use step";
  const db = await getDatabase(process.env);
  const run = await getDailyRun(db, learningDate);
  if (!run || run.status !== "running") {
    return { failed: true, reason: "daily_run_not_active" };
  }
  const deadlineAt = run.deadline_at ? new Date(run.deadline_at).getTime() : deadlineAtMs;
  if (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt - 2_000) {
    return { deadlineReached: true };
  }

  const snapshot = await db.prepare(
    "SELECT max_message_id::text AS max_message_id, personality_complete, thematic_complete " +
    "FROM daily_learning_chat_snapshots WHERE learning_date = ?::date AND chat_id = ?"
  ).bind(learningDate, chatId).first();
  if (!snapshot) return { retry: true };

  const maxMessageId = String(snapshot.max_message_id || "0");
  const alreadyComplete = stage === "personality"
    ? snapshot.personality_complete
    : snapshot.thematic_complete;
  if (alreadyComplete) return { ok: true, alreadyComplete: true };

  if (BigInt(maxMessageId) === 0n) {
    const column = stage === "personality" ? "personality_complete" : "thematic_complete";
    await db.prepare(
      "UPDATE daily_learning_chat_snapshots SET " + column + " = TRUE, updated_at = NOW() " +
      "WHERE learning_date = ?::date AND chat_id = ?"
    ).bind(learningDate, chatId).run();
    return { ok: true, emptySnapshot: true };
  }

  // Exactly one Gemini request is permitted in an individual durable step.
  const modelBudget = {
    calls: 0,
    maxCalls: 1,
    deadlineAt: Math.min(deadlineAt - 2_000, Date.now() + 20_000),
  };
  const env = { ...process.env, DB: db };
  let result;
  try {
    if (stage === "personality") {
      result = await processChatPersonalityMemory(env, chatId, {
        scheduledLearning: true,
        snapshotMessageId: maxMessageId,
        modelBudget,
      });
    } else if (stage === "thematic") {
      result = await processChatMemory(env, chatId, {
        snapshotMessageId: maxMessageId,
        allowPartialBatch: true,
        deferRebuild: true,
        rebuildLimit: 1,
        modelBudget,
      });
    } else {
      throw new Error("Unknown daily learning stage: " + stage);
    }
  } catch (error) {
    console.warn("[MIB] Daily learning step failed:", {
      learningDate,
      chatId,
      stage,
      message: String(error?.message || error).slice(0, 240),
    });
    await markStageFailed(db, learningDate, chatId, stage, "processing_error");
    return { failed: true, reason: "processing_error" };
  }

  // On 429 or any other provider error, preserve all cursors and stop today's
  // AI queue. The next day's Workflow resumes from the first unprocessed batch.
  if (result?.error) {
    await markStageFailed(db, learningDate, chatId, stage, "gemini_or_memory_error");
    return { failed: true, reason: "gemini_or_memory_error" };
  }
  if (result?.skipped === "busy" || result?.skipped === "model_budget_exhausted") {
    return { retry: true };
  }

  if (stage === "personality") {
    const state = await db.prepare(
      "SELECT last_processed_message_id::text AS last_processed_message_id " +
      "FROM chat_personality_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    const cursor = state?.last_processed_message_id == null
      ? 0n
      : BigInt(state.last_processed_message_id);

    if (cursor >= BigInt(maxMessageId)) {
      await db.prepare(
        "UPDATE daily_learning_chat_snapshots SET personality_complete = TRUE, " +
        "personality_error = NULL, updated_at = NOW() " +
        "WHERE learning_date = ?::date AND chat_id = ?"
      ).bind(learningDate, chatId).run();
      return { ok: true, complete: true, processed: Number(result?.processed || 0) };
    }
    if (result?.processed === 0 && result?.advanced !== true) return { retry: true };
    return { ok: true, processed: Number(result?.processed || 0) };
  }

  const state = await db.prepare(
    "SELECT last_processed_message_id::text AS last_processed_message_id, needs_rebuild " +
    "FROM chat_memory_state WHERE chat_id = ?"
  ).bind(chatId).first();
  const cursor = state?.last_processed_message_id == null
    ? 0n
    : BigInt(state.last_processed_message_id);

  if (cursor >= BigInt(maxMessageId) && !state?.needs_rebuild) {
    await db.prepare(
      "UPDATE daily_learning_chat_snapshots SET thematic_complete = TRUE, " +
      "thematic_error = NULL, updated_at = NOW() " +
      "WHERE learning_date = ?::date AND chat_id = ?"
    ).bind(learningDate, chatId).run();
    return { ok: true, complete: true, indexed: Number(result?.indexed || 0) };
  }

  if (result?.skipped && result.skipped !== "busy") return { retry: true };
  if (result?.retry || result?.waiting_for_rebuild || state?.needs_rebuild) {
    return { ok: true, retry: true, indexed: Number(result?.indexed || 0) };
  }
  if (result?.indexed === 0 && result?.advanced !== true && cursor < BigInt(maxMessageId)) {
    return { failed: true, reason: "thematic_memory_made_no_progress" };
  }
  return { ok: true, indexed: Number(result?.indexed || 0) };
}

async function markStageFailed(db, learningDate, chatId, stage, reason) {
  const column = stage === "personality" ? "personality_error" : "thematic_error";
  await db.prepare(
    "UPDATE daily_learning_chat_snapshots SET " + column + " = ?, updated_at = NOW() " +
    "WHERE learning_date = ?::date AND chat_id = ?"
  ).bind(reason, learningDate, chatId).run();
  await db.prepare(
    "UPDATE daily_learning_runs SET status = 'partial', last_error = ?, updated_at = NOW() " +
    "WHERE learning_date = ?::date AND status = 'running'"
  ).bind(stage + ":" + reason, learningDate).run();
}

export async function finalizeDailyLearningRunStep(learningDate, requestedStatus, reason = null) {
  "use step";
  const db = await getDatabase(process.env);
  const counts = await db.prepare(
    "SELECT COUNT(*)::integer AS chats, " +
    "COUNT(*) FILTER (WHERE personality_complete) AS personality_complete, " +
    "COUNT(*) FILTER (WHERE thematic_complete) AS thematic_complete " +
    "FROM daily_learning_chat_snapshots WHERE learning_date = ?::date"
  ).bind(learningDate).first();

  const chatCount = Number(counts?.chats || 0);
  const allComplete = chatCount === Number(counts?.personality_complete || 0) &&
    chatCount === Number(counts?.thematic_complete || 0);
  const status = requestedStatus === "completed" && allComplete ? "completed" : "partial";

  await db.prepare(
    "UPDATE daily_learning_runs SET status = ?, completed_at = NOW(), " +
    "last_error = COALESCE(?, last_error), updated_at = NOW() " +
    "WHERE learning_date = ?::date"
  ).bind(status, reason, learningDate).run();

  return {
    status,
    learningDate,
    chats: chatCount,
    personalityComplete: Number(counts?.personality_complete || 0),
    thematicComplete: Number(counts?.thematic_complete || 0),
    reason,
  };
}
