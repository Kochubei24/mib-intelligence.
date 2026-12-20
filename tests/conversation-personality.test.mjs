import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CONVERSATIONAL_REPLY_CHARS,
  MIB_CONVERSATION_LENGTH_RULE,
  MIB_CONVERSATION_PERSONALITY_PROMPT,
  buildConversationSystemPrompt,
  countVisibleCharacters,
  fitReplyWithinLimit,
  isWithinConversationalReplyLimit,
  shortenAtNaturalBoundary,
} from "../src/conversation-personality.js";

test("ordinary conversational reply limit is exactly 444 visible characters", () => {
  assert.equal(MAX_CONVERSATIONAL_REPLY_CHARS, 444);
  assert.equal(countVisibleCharacters("я".repeat(444)), 444);
  assert.equal(isWithinConversationalReplyLimit("я".repeat(444)), true);
  assert.equal(isWithinConversationalReplyLimit("я".repeat(445)), false);
});

test("visible character counting treats joined emoji as one grapheme", () => {
  assert.equal(countVisibleCharacters("A🖤👩‍💻"), 3);
});

test("fallback keeps complete sentences when the answer can be shortened at a sentence boundary", () => {
  const firstSentence = "Первый вывод полностью сформулирован и содержит полезную мысль.";
  const source = firstSentence + " " + "Второе предложение. ".repeat(30);
  const shortened = shortenAtNaturalBoundary(source);
  assert.ok(countVisibleCharacters(shortened) <= MAX_CONVERSATIONAL_REPLY_CHARS);
  assert.ok(shortened.startsWith(firstSentence));
  assert.ok(shortened.endsWith("…"));
});

test("fallback never cuts a word when one sentence alone exceeds the limit", () => {
  const source = ("важное слово ").repeat(80);
  const shortened = shortenAtNaturalBoundary(source);
  assert.ok(countVisibleCharacters(shortened) <= MAX_CONVERSATIONAL_REPLY_CHARS);
  assert.ok(shortened.endsWith("…"));
  assert.ok(!shortened.slice(0, -1).endsWith("важно"));
});

test("fallback prefers an early complete word boundary over cutting a later word", () => {
  const source = "Короткое начало " + "непрерывно".repeat(60);
  const shortened = shortenAtNaturalBoundary(source);
  assert.ok(countVisibleCharacters(shortened) <= MAX_CONVERSATIONAL_REPLY_CHARS);
  assert.ok(shortened.startsWith("Короткое начало"));
  assert.ok(shortened.endsWith("…"));
  assert.equal(shortened, "Короткое начало…");
});

test("fallback never splits a joined emoji grapheme at a word boundary", () => {
  const source = ("👩‍💻 важное слово ").repeat(80);
  const shortened = shortenAtNaturalBoundary(source);
  assert.ok(countVisibleCharacters(shortened) <= MAX_CONVERSATIONAL_REPLY_CHARS);
  assert.ok(shortened.endsWith("…"));
  assert.ok(!shortened.endsWith("\u200d…"));
  for (let index = 0; index < shortened.length; index++) {
    const unit = shortened.charCodeAt(index);
    assert.ok(!(unit >= 0xD800 && unit <= 0xDBFF && !/^[\uDC00-\uDFFF]/u.test(shortened[index + 1] || "")));
    assert.ok(!(unit >= 0xDC00 && unit <= 0xDFFF && (index === 0 || !/^[\uD800-\uDBFF]/u.test(shortened[index - 1]))));
  }
});

test("already-short replies do not trigger an unnecessary model rewrite", async () => {
  let rewriteCalls = 0;
  const reply = await fitReplyWithinLimit("Да, всё верно. 🖤", async () => {
    rewriteCalls++;
    return "unexpected";
  });
  assert.equal(reply, "Да, всё верно. 🖤");
  assert.equal(rewriteCalls, 0);
});

test("overlong replies use a successful concise rewrite", async () => {
  let requestedLimit = 0;
  const source = "Длинный исходный ответ. ".repeat(40);
  const reply = await fitReplyWithinLimit(source, async (_text, limit) => {
    requestedLimit = limit;
    return "Сохранил главное и ответил по существу.";
  });
  assert.equal(requestedLimit, MAX_CONVERSATIONAL_REPLY_CHARS);
  assert.equal(reply, "Сохранил главное и ответил по существу.");
});

test("failed model rewriting falls back to complete sentences under the hard limit", async () => {
  const firstSentence = "Главный вывод сохранён полностью.";
  const source = firstSentence + " " + "Дополнительная деталь. ".repeat(40);
  const reply = await fitReplyWithinLimit(source, async () => {
    throw new Error("synthetic model timeout");
  });
  assert.ok(countVisibleCharacters(reply) <= MAX_CONVERSATIONAL_REPLY_CHARS);
  assert.ok(reply.startsWith(firstSentence));
  assert.ok(reply.endsWith("…"));
});

test("an overlong model rewrite is also constrained by the local hard limit", async () => {
  const source = "Короткая исходная мысль. " + "Дальнейшие пояснения. ".repeat(30);
  const reply = await fitReplyWithinLimit(source, async () => "Переписанный текст. ".repeat(40));
  assert.ok(countVisibleCharacters(reply) <= MAX_CONVERSATIONAL_REPLY_CHARS);
  assert.ok(reply.startsWith("Переписанный текст."));
});

test("personality instructions define an identifiable but non-performative conversational style", () => {
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /наблюдательност/iu);
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /ирони/iu);
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /не притворяйся человеком/iu);
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /не поддакивай автоматически/iu);
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /не приписывай собеседнику утверждения/iu);
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /сначала ответь именно на заданный вопрос/iu);
});

test("public and Creator prompts share the same voice and length policy", () => {
  const publicPrompt = buildConversationSystemPrompt(false);
  const creatorPrompt = buildConversationSystemPrompt(true);
  assert.match(publicPrompt, /наблюдательност/iu);
  assert.match(publicPrompt, /444 видимых символ/iu);
  assert.doesNotMatch(publicPrompt, /Подтверждённый собеседник — Кочубей/iu);
  assert.match(creatorPrompt, /Подтверждённый собеседник — Кочубей/iu);
  assert.match(creatorPrompt, /без раболепия/iu);
});

test("length instruction defines 444 as a hard ceiling rather than a target", () => {
  assert.match(MIB_CONVERSATION_LENGTH_RULE, /444/);
  assert.match(MIB_CONVERSATION_LENGTH_RULE, /максимум, а не целевой объём/iu);
});
