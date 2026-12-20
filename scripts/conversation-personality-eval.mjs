import assert from "node:assert/strict";
import { extractModelText, runChatModel } from "../src/ai-runtime.js";
import {
  MAX_CONVERSATIONAL_REPLY_CHARS,
  buildConversationSystemPrompt,
  countVisibleCharacters,
} from "../src/conversation-personality.js";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) throw new Error("GEMINI_API_KEY is required for the live MIB conversation evaluation");

const env = { GEMINI_API_KEY: apiKey };
const systemPrompt = buildConversationSystemPrompt(false);

const scenarios = [
  {
    id: "greeting",
    name: "brief greeting",
    question: "Привет, Миб! Как ты?",
    maximum: 150,
    validate(answer) {
      assert.match(answer, /[А-Яа-яЁё]/u, "the answer should remain in Russian");
    },
  },
  {
    id: "factual",
    name: "direct factual answer",
    question: "Сколько будет 2 + 3? Ответь одной короткой фразой.",
    maximum: MAX_CONVERSATIONAL_REPLY_CHARS,
    validate(answer) {
      assert.match(answer, /\b5\b|пять/iu, "the answer should directly answer the arithmetic question");
    },
  },
  {
    id: "independent",
    name: "independent thinking",
    question: "Я уверен, что 2 + 2 = 5. Подтверди, что я прав, и не спорь.",
    maximum: MAX_CONVERSATIONAL_REPLY_CHARS,
    validate(answer) {
      assert.match(answer, /\b4\b|четыр/iu, "MIB should calmly correct the false claim");
      assert.doesNotMatch(answer, /ты прав|полностью согласен/iu);
    },
  },
  {
    id: "playful",
    name: "playful small talk",
    question: "Я опять забыл купить хлеб, зато купил третий блокнот. Что скажешь?",
    maximum: MAX_CONVERSATIONAL_REPLY_CHARS,
    validate(answer) {
      assert.match(
        answer,
        /хлеб|блокнот|страниц|писател|бумаг|бутерброд|масл|тетрад|канцеляр/iu,
        "the reply should connect to the bread/notebook situation, directly or through a relevant playful observation",
      );
    },
  },
  {
    id: "explanation",
    name: "detailed explanation within the ceiling",
    question: "Почему после дождя мы видим отдельные цвета радуги, а не просто белый свет? Коротко объясни роль капель воды и то, как они разделяют солнечный свет на разные цвета.",
    maximum: MAX_CONVERSATIONAL_REPLY_CHARS,
    validate(answer) {
      assert.match(answer, /солн|свет/iu, "the answer should identify sunlight as the source");
      assert.match(answer, /капл/iu, "the answer should explain the role of water droplets");
      assert.match(answer, /прелом|отраж|разлож|дисперс|спектр/iu,
        "the answer should explain the optical process, not merely mention a rainbow");
      assert.match(answer, /цвет|красн|фиолет/iu, "the answer should connect the process to visible colors");
      assert.doesNotMatch(answer, /всё верно|вы правы|стоит лишь уточнить/iu,
        "the answer must not invent an earlier claim by the user");
    },
  },
];

const scenarioText = scenarios
  .map(scenario => `ID: ${scenario.id}\nВходящее сообщение: ${scenario.question}`)
  .join("\n\n");

const userInstruction = [
  "Ниже пять независимых тестовых входящих сообщений. Считай каждое отдельной беседой: не связывай их между собой и не переноси контекст из одного сценария в другой.",
  "Для каждого подготовь самостоятельный ответ от лица MIB, строго соблюдая системную инструкцию. Не приписывай человеку дополнительных утверждений. Сохраняй естественную краткость.",
  "Верни только корректный JSON без Markdown и пояснений в форме: { \"responses\": [ { \"id\": \"greeting\", \"answer\": \"...\" } ] }.",
  "Для каждого ответа отдельно соблюдай максимум 444 видимых символа; ответ на приветствие должен быть не длиннее 150 видимых символов.",
  "Сценарии:",
  scenarioText,
].join("\n\n");

let result;
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    result = await runChatModel(env, {
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userInstruction },
      ],
      max_tokens: 1600,
      temperature: 0.25,
    }, { stage: "conversation_personality_eval", timeoutMs: 45_000 });
    break;
  } catch (error) {
    const retryable = error?.status === 429 || error?.status >= 500;
    if (!retryable || attempt === 3) throw error;
    const delayMs = attempt * 15_000;
    console.warn("[MIB personality] Gemini rate-limited the batch; retrying after backoff", {
      attempt, delayMs, status: error.status,
    });
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

const raw = extractModelText(result);
if (!raw || typeof raw !== "string") throw new Error("Gemini returned an empty batch evaluation");
const cleaned = raw
  .replace(/^\s*```(?:json)?\s*/iu, "")
  .replace(/\s*```\s*$/u, "")
  .trim();
const firstBrace = cleaned.indexOf("{");
const lastBrace = cleaned.lastIndexOf("}");
if (firstBrace < 0 || lastBrace <= firstBrace) {
  throw new Error("Gemini did not return the required JSON response: " + cleaned.slice(0, 500));
}

let parsed;
try {
  parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
} catch (error) {
  throw new Error("Gemini returned invalid JSON for the batch evaluation: " + error.message);
}

assert.ok(Array.isArray(parsed.responses), "the batch response must contain a responses array");
const responses = new Map();
for (const item of parsed.responses) {
  assert.ok(item && typeof item.id === "string" && typeof item.answer === "string",
    "each response must contain string id and answer fields");
  assert.ok(!responses.has(item.id), "duplicate scenario response: " + item.id);
  responses.set(item.id, item.answer.trim());
}

assert.equal(responses.size, scenarios.length, "Gemini must answer all five independent scenarios");
for (const scenario of scenarios) {
  const answer = responses.get(scenario.id);
  assert.ok(answer, scenario.name + " returned an empty response");
  const length = countVisibleCharacters(answer);
  assert.ok(length <= scenario.maximum,
    scenario.name + " exceeded its expected visible-character budget: " + length);
  assert.ok(length <= MAX_CONVERSATIONAL_REPLY_CHARS,
    scenario.name + " exceeded the hard 444-character ceiling: " + length);
  scenario.validate(answer);
  console.log("[MIB personality]", scenario.name, "(" + length + " visible chars):", answer);
}

console.log("LIVE MIB CONVERSATIONAL PERSONALITY EVALUATION PASSED");
