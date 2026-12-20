import { CONTROL_SESSION_COOKIE, verifyControlSession } from "../../src/control-auth.js";
import { getDatabase } from "../../src/vercel-runtime.js";

const INCOMING_STATUSES = ["processing", "prepared", "delivering", "blocked", "completed", "failed", "ignored"];
const HISTORY_STATUSES = ["queued", "running", "completed", "sending", "sent", "failed"];
const NOTIFICATION_STATUSES = ["pending", "sending", "sent"];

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
  res.setHeader("Vary", "Cookie");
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
  const text = String(value ?? "");
  return /^\d{1,20}$/.test(text) ? text : null;
}

function normalizeJobId(value) {
  const text = String(value ?? "").toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(text)
    ? text
    : null;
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

export function serializeHistoryJobs(rows) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const jobId = normalizeJobId(row?.job_id);
    const chatId = normalizeChatId(row?.chat_id);
    if (!jobId || !chatId) return [];
    return [{
      jobId,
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
    const jobId = normalizeJobId(row?.job_id);
    const chatId = normalizeChatId(row?.chat_id);
    if (!jobId || !chatId) return [];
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

async function readOperationsSnapshot(db) {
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
  ];

  const [incomingCounts, incomingRows, historyCounts, historyRows, notificationCounts, notificationRows, memoryState, lockState] =
    await Promise.all(queries);

  const incoming = serializeQueueStatusCounts(rowsOf(incomingCounts), INCOMING_STATUSES);
  const history = serializeQueueStatusCounts(rowsOf(historyCounts), HISTORY_STATUSES);
  const notifications = serializeQueueStatusCounts(rowsOf(notificationCounts), NOTIFICATION_STATUSES);
  const pendingMemory = normalizeCount(memoryState?.pending_communities);
  const dueMemory = normalizeCount(memoryState?.due_communities);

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
    historyJobs: serializeHistoryJobs(rowsOf(historyRows)),
    failureNotifications: serializeFailureNotifications(rowsOf(notificationRows)),
  };
}

export default async function handler(req, res) {
  setSecurityHeaders(res);
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  const env = process.env;
  if (!environmentIsConfigured(env)) {
    sendJson(res, 503, { ok: false, error: "control_unavailable" });
    return;
  }

  const session = verifyControlSession(getCookie(req, CONTROL_SESSION_COOKIE), {
    botToken: env.TELEGRAM_BOT_TOKEN,
    creatorId: env.CREATOR_TELEGRAM_ID,
  });
  if (!session) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  try {
    const db = await getDatabase(env);
    const snapshot = await readOperationsSnapshot(db);
    sendJson(res, 200, { ok: true, ...snapshot });
  } catch (error) {
    console.error("[MIB] Control operations lookup failed:", error);
    sendJson(res, 503, { ok: false, error: "operations_unavailable" });
  }
}
