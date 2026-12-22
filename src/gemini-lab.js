import { buildConversationSystemPrompt } from "./conversation-personality.js";

export const GEMINI_LAB_MAX_MESSAGES = 16;
export const GEMINI_LAB_MAX_MESSAGE_CHARACTERS = 6_000;
export const GEMINI_LAB_MAX_CONTEXT_CHARACTERS = 24_000;

export function normalizeGeminiLabMessages(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > GEMINI_LAB_MAX_MESSAGES) {
    throw new Error("Передай от 1 до 16 сообщений лабораторного диалога.");
  }

  const messages = value.map((message, index) => {
    const role = message?.role;
    if (role !== "user" && role !== "assistant") {
      throw new Error("В лабораторный диалог можно передавать только реплики пользователя и MIB.");
    }
    if ((role === "user") !== (index % 2 === 0)) {
      throw new Error("История диалога имеет неверный порядок сообщений.");
    }

    const content = typeof message?.content === "string" ? message.content.trim() : "";
    if (!content) throw new Error("Пустые сообщения нельзя отправлять в лабораторию.");
    if (content.length > GEMINI_LAB_MAX_MESSAGE_CHARACTERS) {
      throw new Error("Одно сообщение превышает допустимый размер.");
    }
    return { role, content };
  });

  if (messages[0]?.role !== "user" || messages.at(-1)?.role !== "user") {
    throw new Error("История должна начинаться и заканчиваться сообщением пользователя.");
  }

  const totalCharacters = messages.reduce((total, message) => total + message.content.length, 0);
  if (totalCharacters > GEMINI_LAB_MAX_CONTEXT_CHARACTERS) {
    throw new Error("Контекст лабораторного диалога слишком большой. Очисти диалог и начни заново.");
  }

  return messages;
}

export function buildGeminiLabModelInput(value) {
  const messages = normalizeGeminiLabMessages(value);
  return {
    messages: [
      { role: "system", content: buildConversationSystemPrompt(true) },
      ...messages,
    ],
    max_tokens: 700,
    reasoning_effort: "high",
  };
}
