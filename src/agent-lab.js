import { timingSafeEqual } from "node:crypto";

const MAX_BODY_BYTES = 5_000;
const MAX_QUESTION_CHARS = 1_500;

const AGENT_LAB_BRANCH = "feat/agent-core-preview-lab";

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
  if (!["topics", "conversation", "history", "multi_history", "topic"].includes(mode)) {
    throw new Error("Неизвестный режим испытания.");
  }
  if (mode === "topics") return { mode };

  const question = String(value.question || "").trim();
  if (!question) throw new Error("Напиши вопрос для MIB.");
  if (question.length > MAX_QUESTION_CHARS) {
    throw new Error("Вопрос слишком длинный. Максимум 1500 символов.");
  }

  if (mode === "topic") {
    const topicNumber = Number(value.topicNumber);
    if (!Number.isSafeInteger(topicNumber) || topicNumber < 1 || topicNumber > 12) {
      throw new Error("Выбери корректный номер темы.");
    }
    return { mode, question, topicNumber };
  }
  return { mode, question };
}
