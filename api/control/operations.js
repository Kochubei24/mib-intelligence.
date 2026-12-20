import { randomUUID } from "node:crypto";
import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../src/control-auth.js";
import { verifyStoredControlSession } from "../../src/control-session-store.js";
import { acquireProcessingLock, releaseProcessingLock } from "../../src/processing-lock.js";
import {
  cancelBlockedTelegramUpdateTaskFromControl,
  retryBlockedTelegramUpdateTaskFromControl,
} from "../../src/telegram-update-tasks.js";
import { recoverPendingTelegramDeliveries } from "../../src/telegram-update-recovery.js";
import { getDatabase } from "../../src/vercel-runtime.js";

const INCOMING_STATUSES = ["processing", "prepared", "delivering", "blocked", "completed", "failed", "ignored"];
const HISTORY_STATUSES = ["queued", "running", "completed", "sending", "sent", "failed"];
const NOTIFICATION_STATUSES = ["pending", "sending", "sent"];
const EVENT_STATUSES = [...new Set([...INCOMING_STATUSES, ...HISTORY_STATUSES, ...NOTIFICATION_STATUSES])];
const OPERATION_EVENT_SOURCES = ["telegram_update", "history_job", "history_notification", "control"];
const MAX_BODY_BYTES = 4_000;
const EVENT_PAGE_SIZE = 30;

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function setSecurityHeaders(res) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Vary", "Cookie, Origin");
}

function getCookie(req, name) {
  const header = String(req.headers?.cookie || "");
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function isSameOrigin(req) {
  const origin = String(req.headers?.origin || "");
  const hostHeader = req.headers?.["x-forwarded-host"] || req.headers?.host || "";
  const protocol = String(req.headers?.["x-forwarded-proto"] || "")
    .split(",")[0].trim().toLowerCase();
  const host = String(hostHeader).split(",")[0].trim().toLowerCase();
  if (!origin || !host || protocol !== "https") return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function readBody(req) {
  const contentLength = Number(req.headers?.["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) return null;
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return Buffer.byteLength(JSON.stringify(req.body), "utf8") <= MAX_BODY_BYTES ? req.body : null;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : req.body;
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function environmentIsConfigured(env) {
  return Boolean(
    env?.DATABASE_URL &&
    env?.TELEGRAM_BOT_TOKEN &&
    /^\d+$/.test(String(env?.CREATOR_TELEGRAM_ID || "").trim()),
  );
}

function normalizeTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeCount(value) {
  const text = String(value ?? "0");
  return /^\d+$/.test(text) ? text : "0";
}

function normalizeStatus(value, allowed) {
  const status = String(value || "");
  return allowed.includes(status) ? status : "unknown";
}

function normalizeErrorCode(value) {
  const code = String(value || "").trim().toLowerCase();
  return /^[a-z0-9_:-]{1,80}$/.test(code) ? code : null;
}

function normalizeChatId(value) {
  const text = String(value ?? "");
  return /^-?\d{1,20}$/.test(text) ? text : null;
}

function normalizeUpdateId(value) {
  const text = String(value ?? "").trim();
  return /^\d{1,20}$/.test(text) ? text : null;
}

function normalizeEventId(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,19}$/.test(text)) return null;
  try {
    const number = BigInt(text);
    return number > 0n ? number.toString() : null;
  } catch {
    return null;
  }
}

function normalizeTitle(value) {
  return String(value || "Сообщество без названия")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "Сообщество без названия";
}

function normalizeAttempts(value) {
  const number = Number(value ?? 0);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function rowsOf(result) {
  return Array.isArray(result?.results) ? result.results : [];
}

function parseRequestUrl(req) {
  const host = req.headers?.host || "localhost";
  return new URL(req.url || "/", "https://" + host);
}

export function serializeQueueStatusCounts(rows, allowedStatuses) {
  const byStatus = Object.fromEntries(allowedStatuses.map(status => [status, "0"]));
  for (const row of Array.isArray(rows) ? rows : []) {
    const status = normalizeStatus(row?.status, allowedStatuses);
    if (status !== "unknown") byStatus[status] = normalizeCount(row?.count);
  }
  const total = Object.values(byStatus).reduce((sum, value) => sum + BigInt(value), 0n);
  return { total: total.toString(), byStatus };
}

export function serializeIncomingTasks(rows) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const updateId = normalizeUpdateId(row?.update_id);
    const chatId = normalizeChatId(row?.chat_id);
    if (!updateId || !chatId) return [];
    return [{
      updateId,
      chatId,
      communityTitle: normalizeTitle(row?.community_title),
      status: normalizeStatus(row?.status, INCOMING_STATUSES),
      attemptCount: Math.max(1, normalizeAttempts(row?.attempt_count)),
      createdAt: normalizeTimestamp(row?.created_at),
      updatedAt: normalizeTimestamp(row?.updated_at),
      nextAttemptAt: normalizeTimestamp(row?.next_attempt_at),
      leaseUntil: normalizeTimestamp(row?.lease_until),
      processingDeadlineAt: normalizeTimestamp(row?.processing_deadline_at),
      deliveryDeadlineAt: normalizeTimestamp(row?.delivery_deadline_at),
      completedAt: normalizeTimestamp(row?.completed_at),
      hasError: row?.has_error === true,
    }];
  });
}

export function serializeBlockedDeliveries(rows) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const updateId = normalizeUpdateId(row?.update_id);
    const chatId = normalizeChatId(row?.chat_id);
    if (!updateId || !chatId) return [];
    const commandName = String(row?.command_name || "").toLowerCase();
    return [{
      updateId,
      chatId,
      communityTitle: normalizeTitle(row?.community_title),
      commandName: /^[a-z_]{1,40}$/.test(commandName) ? commandName : null,
      completedParts: normalizeAttempts(row?.completed_parts),
      totalParts: normalizeAttempts(row?.total_parts),
      attemptCount: normalizeAttempts(row?.attempt_count),
      acceptedParts: normalizeAttempts(row?.accepted_parts),
      createdAt: normalizeTimestamp(row?.created_at),
      updatedAt: normalizeTimestamp(row?.updated_at),
      deliveryDeadlineAt: normalizeTimestamp(row?.delivery_deadline_at),
      hasError: row?.has_error === true,
    }];
  });
}

export function serializeHistoryJobs(rows) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const chatId = normalizeChatId(row?.chat_id);
    const uuid = String(row?.job_id || "").toLowerCase();
    const validUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid);
    if (!validUuid || !chatId) return [];
    return [{
      jobId: uuid,
      chatId,
      communityTitle: normalizeTitle(row?.community_title),
      status: normalizeStatus(row?.status, HISTORY_STATUSES),
      createdAt: normalizeTimestamp(row?.created_at),
      updatedAt: normalizeTimestamp(row?.updated_at),
      completedAt: normalizeTimestamp(row?.completed_at),
      messageCount: normalizeCount(row?.message_count),
      chunkCount: normalizeCount(row?.chunk_count),
      workflowStartAttempts: normalizeAttempts(row?.workflow_start_attempts),
      workflowStartNextAttemptAt: normalizeTimestamp(row?.workflow_start_next_attempt_at),
      processingDeadlineAt: normalizeTimestamp(row?.processing_deadline_at),
      deliveryDeadlineAt: normalizeTimestamp(row?.delivery_deadline_at),
      deliveredParts: normalizeCount(row?.delivered_parts),
      expectedParts: normalizeCount(row?.expected_parts),
      lastDeliveredAt: normalizeTimestamp(row?.last_delivered_at),
      errorCode: normalizeErrorCode(row?.error_code),
    }];
  });
}

export function serializeFailureNotifications(rows) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const jobId = String(row?.job_id || "").toLowerCase();
    const chatId = normalizeChatId(row?.chat_id);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(jobId) || !chatId) return [];
    return [{
      jobId,
      chatId,
      communityTitle: normalizeTitle(row?.community_title),
      status: normalizeStatus(row?.status, NOTIFICATION_STATUSES),
      attempts: normalizeAttempts(row?.attempts),
      createdAt: normalizeTimestamp(row?.created_at),
      updatedAt: normalizeTimestamp(row?.updated_at),
      nextAttemptAt: normalizeTimestamp(row?.next_attempt_at),
      claimedAt: normalizeTimestamp(row?.claimed_at),
      sentAt: normalizeTimestamp(row?.sent_at),
      hasError: row?.has_error === true,
    }];
  });
}

export function serializeOperationEvents(rows) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const id = normalizeEventId(row?.event_id);
    const source = String(row?.event_source || "");
    const eventType = String(row?.event_type || "").toLowerCase();
    const chatId = row?.chat_id == null ? null : normalizeChatId(row.chat_id);
    if (!id || !OPERATION_EVENT_SOURCES.includes(source) ||
        !/^[a-z_]{2,64}$/.test(eventType) || (row?.chat_id != null && !chatId)) return [];
    return [{
      id,
      source,
      eventType,
      entityId: String(row?.entity_id || "").slice(0, 80),
      chatId,
      communityTitle: row?.community_title ? normalizeTitle(row.community_title) : null,
      fromStatus: row?.from_status == null ? null : normalizeStatus(row.from_status, EVENT_STATUSES),
      toStatus: row?.to_status == null ? null : normalizeStatus(row.to_status, EVENT_STATUSES),
      attemptCount: row?.attempt_count == null ? null : normalizeAttempts(row.attempt_count),
      progressCompleted: row?.progress_completed == null ? null : normalizeAttempts(row.progress_completed),
      progressTotal: row?.progress_total == null ? null : normalizeAttempts(row.progress_total),
      scheduledAt: normalizeTimestamp(row?.scheduled_at),
      hasError: row?.has_error === true,
      actorIsCreator: row?.actor_telegram_id != null,
      createdAt: normalizeTimestamp(row?.created_at),
    }];
  });
}

async function readOperationsSnapshot(db, beforeEventId = null) {
  const queries = [
    db.prepare(
      "SELECT task.status, COUNT(*)::text AS count " +
      "FROM mib_telegram_update_tasks AS task " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = task.chat_id " +
      "GROUP BY task.status"
    ).all(),
    db.prepare(
      "SELECT task.update_id::text AS update_id, task.chat_id::text AS chat_id, " +
      "COALESCE(NULLIF(chat.title, ''), NULLIF(allowed.title, ''), 'Сообщество без названия') AS community_title, " +
      "task.status, task.attempt_count, task.created_at, task.updated_at, task.next_attempt_at, " +
      "task.lease_until, task.processing_deadline_at, task.delivery_deadline_at, task.completed_at, " +
      "(task.last_error IS NOT NULL) AS has_error " +
      "FROM mib_telegram_update_tasks AS task " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = task.chat_id " +
      "LEFT JOIN chats AS chat ON chat.chat_id = task.chat_id " +
      "ORDER BY task.updated_at DESC, task.update_id DESC LIMIT 15"
    ).all(),
    db.prepare(
      "SELECT task.update_id::text AS update_id, task.chat_id::text AS chat_id, " +
      "COALESCE(NULLIF(chat.title, ''), NULLIF(allowed.title, ''), 'Сообщество без названия') AS community_title, " +
      "task.command_name, task.next_part_index AS completed_parts, " +
      "jsonb_array_length(task.response_parts) AS total_parts, task.attempt_count, " +
      "jsonb_array_length(task.telegram_message_ids) AS accepted_parts, " +
      "task.created_at, task.updated_at, task.delivery_deadline_at, " +
      "(task.last_error IS NOT NULL) AS has_error " +
      "FROM mib_telegram_update_tasks AS task " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = task.chat_id " +
      "LEFT JOIN chats AS chat ON chat.chat_id = task.chat_id " +
      "WHERE task.status = 'blocked' AND task.response_parts IS NOT NULL " +
      "ORDER BY task.created_at ASC, task.update_id ASC LIMIT 20"
    ).all(),
    db.prepare(
      "SELECT job.status, COUNT(*)::text AS count " +
      "FROM history_analysis_jobs AS job " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = job.chat_id " +
      "GROUP BY job.status"
    ).all(),
    db.prepare(
      "SELECT job.id::text AS job_id, job.chat_id::text AS chat_id, " +
      "COALESCE(NULLIF(chat.title, ''), NULLIF(allowed.title, ''), 'Сообщество без названия') AS community_title, " +
      "job.status, job.created_at, job.updated_at, job.completed_at, job.message_count, job.chunk_count, " +
      "job.workflow_start_attempts, job.workflow_start_next_attempt_at, job.processing_deadline_at, " +
      "job.delivery_deadline_at, job.error_code, " +
      "COALESCE(delivery.parts_delivered, 0)::text AS delivered_parts, " +
      "COALESCE(delivery.parts_expected, job.delivery_part_count, 0)::text AS expected_parts, " +
      "delivery.last_delivered_at " +
      "FROM history_analysis_jobs AS job " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = job.chat_id " +
      "LEFT JOIN chats AS chat ON chat.chat_id = job.chat_id " +
      "LEFT JOIN LATERAL (" +
      "SELECT COUNT(*) AS parts_delivered, MAX(part_count) AS parts_expected, MAX(delivered_at) AS last_delivered_at " +
      "FROM history_analysis_job_deliveries WHERE job_id = job.id" +
      ") AS delivery ON TRUE " +
      "ORDER BY job.updated_at DESC, job.created_at DESC LIMIT 15"
    ).all(),
    db.prepare(
      "SELECT notice.status, COUNT(*)::text AS count " +
      "FROM history_analysis_job_notifications AS notice " +
      "JOIN history_analysis_jobs AS job ON job.id = notice.job_id " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = job.chat_id " +
      "GROUP BY notice.status"
    ).all(),
    db.prepare(
      "SELECT notice.job_id::text AS job_id, job.chat_id::text AS chat_id, " +
      "COALESCE(NULLIF(chat.title, ''), NULLIF(allowed.title, ''), 'Сообщество без названия') AS community_title, " +
      "notice.status, notice.attempts, notice.created_at, notice.updated_at, " +
      "notice.next_attempt_at, notice.claimed_at, notice.sent_at, " +
      "(notice.last_error IS NOT NULL) AS has_error " +
      "FROM history_analysis_job_notifications AS notice " +
      "JOIN history_analysis_jobs AS job ON job.id = notice.job_id " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = job.chat_id " +
      "LEFT JOIN chats AS chat ON chat.chat_id = job.chat_id " +
      "ORDER BY notice.updated_at DESC, notice.created_at DESC LIMIT 12"
    ).all(),
    db.prepare(
      "SELECT COUNT(*) FILTER (WHERE state.needs_processing)::text AS pending_communities, " +
      "COUNT(*) FILTER (WHERE state.needs_processing AND " +
      "(state.next_attempt_at IS NULL OR state.next_attempt_at <= NOW()))::text AS due_communities, " +
      "MIN(state.next_attempt_at) FILTER (WHERE state.needs_processing) AS next_attempt_at " +
      "FROM chat_personality_memory_state AS state " +
      "JOIN authorized_chats AS allowed ON allowed.chat_id = state.chat_id"
    ).first(),
    db.prepare(
      "SELECT (lease_until > (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint) AS active, " +
      "to_timestamp(lease_until / 1000.0) AS expires_at " +
      "FROM mib_processing_lock WHERE id = 1"
    ).first(),
    db.prepare(
      "SELECT event.id::text AS event_id, event.event_source, event.entity_id, " +
      "event.chat_id::text AS chat_id, " +
      "COALESCE(NULLIF(chat.title, ''), NULLIF(allowed.title, ''), '') AS community_title, " +
      "event.event_type, event.from_status, event.to_status, event.attempt_count, " +
      "event.progress_completed, event.progress_total, event.scheduled_at, event.has_error, " +
      "event.actor_telegram_id::text AS actor_telegram_id, event.created_at " +
      "FROM mib_operation_events AS event " +
      "LEFT JOIN authorized_chats AS allowed ON allowed.chat_id = event.chat_id " +
      "LEFT JOIN chats AS chat ON chat.chat_id = event.chat_id " +
      "WHERE (event.chat_id IS NULL OR allowed.chat_id IS NOT NULL) " +
      "AND (?::bigint IS NULL OR event.id < ?::bigint) " +
      "ORDER BY event.id DESC LIMIT ?"
    ).bind(beforeEventId, beforeEventId, EVENT_PAGE_SIZE + 1).all(),
  ];

  const [
    incomingCounts,
    incomingRows,
    blockedRows,
    historyCounts,
    historyRows,
    notificationCounts,
    notificationRows,
    memoryState,
    lockState,
    eventRows,
  ] = await Promise.all(queries);

  const incoming = serializeQueueStatusCounts(rowsOf(incomingCounts), INCOMING_STATUSES);
  const history = serializeQueueStatusCounts(rowsOf(historyCounts), HISTORY_STATUSES);
  const notifications = serializeQueueStatusCounts(rowsOf(notificationCounts), NOTIFICATION_STATUSES);
  const pendingMemory = normalizeCount(memoryState?.pending_communities);
  const dueMemory = normalizeCount(memoryState?.due_communities);
  const rawEvents = rowsOf(eventRows);
  const hasMoreEvents = rawEvents.length > EVENT_PAGE_SIZE;
  const events = serializeOperationEvents(rawEvents.slice(0, EVENT_PAGE_SIZE));

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      incoming,
      history,
      notifications,
      personalityMemory: {
        pendingCommunities: pendingMemory,
        dueCommunities: dueMemory,
        nextAttemptAt: normalizeTimestamp(memoryState?.next_attempt_at),
      },
      processingLock: {
        active: lockState?.active === true,
        expiresAt: normalizeTimestamp(lockState?.expires_at),
      },
    },
    incomingTasks: serializeIncomingTasks(rowsOf(incomingRows)),
    blockedDeliveries: serializeBlockedDeliveries(rowsOf(blockedRows)),
    historyJobs: serializeHistoryJobs(rowsOf(historyRows)),
    failureNotifications: serializeFailureNotifications(rowsOf(notificationRows)),
    events,
    hasMoreEvents,
    nextEventCursor: hasMoreEvents ? events.at(-1)?.id || null : null,
  };
}

async function handleDeliveryAction(db, env, session, body, res) {
  const action = body?.action;
  const updateId = normalizeUpdateId(body?.updateId);
  if (!["retry_blocked_delivery", "cancel_blocked_delivery"].includes(action) || !updateId) {
    sendJson(res, 400, { ok: false, error: "invalid_delivery_action" });
    return;
  }

  const processingLockToken = randomUUID();
  const acquired = await acquireProcessingLock(db, processingLockToken, Date.now(), {
    allowPendingTelegramTasks: true,
  });
  if (!acquired) {
    sendJson(res, 409, { ok: false, error: "processing_busy" });
    return;
  }

  let outcome;
  try {
    outcome = action === "retry_blocked_delivery"
      ? await retryBlockedTelegramUpdateTaskFromControl(db, updateId, {
          processingLockToken,
          actorTelegramId: session.userId,
        })
      : await cancelBlockedTelegramUpdateTaskFromControl(db, updateId, {
          processingLockToken,
          actorTelegramId: session.userId,
        });
  } finally {
    await releaseProcessingLock(db, processingLockToken).catch(error => {
      console.error("[MIB] Could not release Control Center delivery-action lock:", error);
    });
  }

  const succeeded = action === "retry_blocked_delivery" ? outcome?.retried : outcome?.cancelled;
  if (!succeeded) {
    const status = outcome?.reason === "not_owner" ? 409 : 404;
    sendJson(res, status, {
      ok: false,
      error: outcome?.reason || "delivery_action_unavailable",
    });
    return;
  }

  let recovery = { found: 0, claimed: 0, completed: 0, failed: 0, skippedBusy: 0 };
  try {
    const result = await recoverPendingTelegramDeliveries(db, { ...env, DB: db }, {
      limit: 1,
      deadlineAt: Date.now() + 35_000,
    });
    recovery = {
      found: Number(result.found || 0),
      claimed: Number(result.claimed || 0),
      completed: Number(result.completed || 0),
      failed: Number(result.failed || 0),
      skippedBusy: Number(result.skippedBusy || 0),
    };
  } catch (error) {
    console.error("[MIB] Immediate Control Center delivery recovery was deferred:", error);
  }

  sendJson(res, 200, {
    ok: true,
    action: action === "retry_blocked_delivery" ? "retried" : "cancelled",
    updateId: outcome.updateId,
    recovery,
  });
}

export default async function handler(req, res) {
  setSecurityHeaders(res);
  if (!["GET", "POST"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, POST");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  const env = process.env;
  if (!environmentIsConfigured(env)) {
    sendJson(res, 503, { ok: false, error: "control_unavailable" });
    return;
  }

  if (req.method === "POST" && !isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
    return;
  }

  const sessionToken = getCookie(req, CONTROL_SESSION_COOKIE);
  const sessionOptions = { botToken: env.TELEGRAM_BOT_TOKEN, creatorId: env.CREATOR_TELEGRAM_ID };
  if (!verifyControlSession(sessionToken, sessionOptions)) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  let db;
  try {
    db = await getDatabase(env);
  } catch {
    sendJson(res, 503, { ok: false, error: "database_unavailable" });
    return;
  }
  let session;
  try { session = await verifyStoredControlSession(db, sessionToken, sessionOptions); }
  catch {
    sendJson(res, 503, { ok: false, error: "session_store_unavailable" });
    return;
  }
  if (!session) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  try {
    if (req.method === "POST") {
      const contentType = String(req.headers?.["content-type"] || "").toLowerCase();
      if (contentType.split(";")[0].trim() !== "application/json") {
        sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
        return;
      }
      const body = readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: "invalid_request" });
        return;
      }
      await handleDeliveryAction(db, env, session, body, res);
      return;
    }

    const url = parseRequestUrl(req);
    const beforeEventId = url.searchParams.has("before")
      ? normalizeEventId(url.searchParams.get("before"))
      : null;
    if (url.searchParams.has("before") && !beforeEventId) {
      sendJson(res, 400, { ok: false, error: "invalid_event_cursor" });
      return;
    }
    const snapshot = await readOperationsSnapshot(db, beforeEventId);
    sendJson(res, 200, { ok: true, ...snapshot });
  } catch (error) {
    console.error("[MIB] Control operations request failed:", error);
    sendJson(res, 503, { ok: false, error: "operations_unavailable" });
  }
}
