import { randomUUID, timingSafeEqual } from "node:crypto";

export const MAX_BODY_BYTES = 64_000;
export const MAX_QUESTION_CHARS = 10_000;

const AGENT_LAB_BRANCH = "feat/agent-core-preview-lab";
const AGENT_LAB_EXECUTION_LOCK_KEY = "734921806252";
const AGENT_LAB_EXECUTION_LEASE_KEY = "global";
export const AGENT_LAB_EXECUTION_LEASE_MS = 210_000;
export const AGENT_LAB_REQUEST_BUDGET_MS = 150_000;

export const PRODUCTION_SINGLE_AGENT_REQUEST_DEADLINE_MS = 30_000;
export const PRODUCTION_SINGLE_AGENT_CONFIG = Object.freeze({
  maxModelCalls: 4,
  maxToolCalls: 3,
  maxTokens: 800,
  reasoningEffort: "low",
  requireToolCallOnFirstStep: true,
  maxModelRequestTimeoutMs: 20_000,
  maxModelRetries: 0,
});

export function getAgentLabToolExecutionHeadroomMs(env = {}) {
  const configured = Number(env.DB_STATEMENT_TIMEOUT_MS || 15_000);
  const statementTimeoutMs = Number.isSafeInteger(configured) && configured > 0
    ? configured
    : 15_000;
  const finalResponseReserveMs = 5_000;
  return Math.min(AGENT_LAB_REQUEST_BUDGET_MS, statementTimeoutMs + finalResponseReserveMs);
}

export function isNeonPooledConnectionString(connectionString) {
  if (typeof connectionString !== "string" || !connectionString) return false;
  try {
    const hostname = new URL(connectionString).hostname.toLowerCase();
    const endpointLabel = hostname.split(".")[0] || "";
    return endpointLabel.endsWith("-pooler");
  } catch {
    return false;
  }
}

export async function acquireAgentLabExecutionLease(db) {
  if (typeof db?.pool?.query !== "function") {
    throw new TypeError("Agent Lab requires a PostgreSQL pool for its execution lease");
  }

  const ownerToken = randomUUID();
  const result = await db.pool.query(
    `INSERT INTO agent_lab_execution_leases (lock_key, owner_token, expires_at, acquired_at)
     VALUES ($1, $2::uuid, NOW() + ($3::bigint * INTERVAL '1 millisecond'), NOW())
     ON CONFLICT (lock_key) DO UPDATE
       SET owner_token = EXCLUDED.owner_token,
           expires_at = EXCLUDED.expires_at,
           acquired_at = NOW()
       WHERE agent_lab_execution_leases.expires_at <= NOW()
     RETURNING owner_token`,
    [AGENT_LAB_EXECUTION_LEASE_KEY, ownerToken, AGENT_LAB_EXECUTION_LEASE_MS],
  );

  if (result.rows?.[0]?.owner_token !== ownerToken) return null;

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    const deletion = await db.pool.query(
      "DELETE FROM agent_lab_execution_leases WHERE lock_key = $1 AND owner_token = $2::uuid RETURNING lock_key",
      [AGENT_LAB_EXECUTION_LEASE_KEY, ownerToken],
    );
    if (deletion.rowCount !== 1) {
      throw new Error("Agent Lab execution lease was no longer owned by this request");
    }
  };
}

export async function acquireAgentLabExecutionLock(db, {
  databaseUrl = process.env.DATABASE_URL,
} = {}) {
  // Neon routes -pooler endpoints through PgBouncer transaction mode. A
  // session-level advisory lock cannot safely span the model/tool requests
  // there, so use an owner-token lease updated by short standalone statements.
  if (isNeonPooledConnectionString(databaseUrl)) {
    return acquireAgentLabExecutionLease(db);
  }

  if (typeof db?.pool?.connect !== "function") {
    throw new TypeError("Agent Lab requires a PostgreSQL pool for its execution lock");
  }

  const client = await db.pool.connect();
  try {
    const result = await client.query(
      "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
      [AGENT_LAB_EXECUTION_LOCK_KEY],
    );
    if (result.rows?.[0]?.acquired !== true) {
      client.release();
      return null;
    }

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      let releaseError = null;
      try {
        const unlock = await client.query(
          "SELECT pg_advisory_unlock($1::bigint) AS released",
          [AGENT_LAB_EXECUTION_LOCK_KEY],
        );
        if (unlock.rows?.[0]?.released !== true) {
          throw new Error("Agent Lab PostgreSQL execution lock was not released by its owning session");
        }
      } catch (error) {
        releaseError = error;
      }
      // Never return a session with a possibly-held advisory lock to the pool.
      if (releaseError) client.release(true);
      else client.release();
      if (releaseError) throw releaseError;
    };
  } catch (error) {
    client.release(true);
    throw error;
  }
}

export function isAgentLabEnvironmentEnabled(env) {
  return Boolean(
    env &&
    env.VERCEL_ENV === "preview" &&
    env.VERCEL_GIT_COMMIT_REF === AGENT_LAB_BRANCH &&
    env.AGENT_LAB_ENABLED === "1"
  );
}

export function agentLabTokenMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !provided || !expected) {
    return false;
  }
  const left = Buffer.from(provided, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function extractAgentLabBearerToken(value) {
  if (typeof value !== "string") return "";
  const authorization = value.trim();
  if (authorization.slice(0, 6).toLowerCase() !== "bearer") return "";
  if (!authorization[6] || authorization[6].trim() !== "") return "";
  const token = authorization.slice(7).trim();
  if (!token || [...token].some(character => character.trim() === "")) return "";
  return token;
}

export function normalizeAgentLabRequest(body) {
  let value = body;
  if (Buffer.isBuffer(value)) value = value.toString("utf8");
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") > MAX_BODY_BYTES) throw new Error("Запрос слишком большой.");
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("Ожидается корректный JSON.");
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Ожидается JSON-объект.");
  }
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_BODY_BYTES) {
    throw new Error("Запрос слишком большой.");
  }

  const mode = String(value.mode || "history").trim();
  if (!["topics", "conversation", "history", "production_single", "multi_history", "multi_judge", "topic"].includes(mode)) {
    throw new Error("Неизвестный режим испытания.");
  }
  if (mode === "topics") return { mode };

  const includeBenchmarkEvidence = value.includeBenchmarkEvidence === true;
  if (includeBenchmarkEvidence && !["history", "production_single", "multi_history", "multi_judge"].includes(mode)) {
    throw new Error("Экспорт benchmark-данных доступен только в режимах исследования истории.");
  }

  const question = String(value.question || "").trim();
  if (!question) throw new Error("Напиши вопрос для MIB.");
  if (question.length > MAX_QUESTION_CHARS) {
    throw new Error("Вопрос слишком длинный. Максимум 10 000 символов.");
  }

  if (mode === "topic") {
    const topicNumber = Number(value.topicNumber);
    if (!Number.isSafeInteger(topicNumber) || topicNumber < 1 || topicNumber > 12) {
      throw new Error("Выбери корректный номер темы.");
    }
    return { mode, question, topicNumber };
  }
  return {
    mode,
    question,
    ...(includeBenchmarkEvidence ? { includeBenchmarkEvidence: true } : {}),
  };
}
