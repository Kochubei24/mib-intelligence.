import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CONVERSATIONAL_REPLY_CHARS,
  MIB_CONVERSATION_LENGTH_RULE,
  MIB_CONVERSATION_PERSONALITY_PROMPT,
  countVisibleCharacters,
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

test("personality instructions define an identifiable but non-performative conversational style", () => {
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /наблюдательност/iu);
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /ирони/iu);
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /не притворяйся человеком/iu);
  assert.match(MIB_CONVERSATION_PERSONALITY_PROMPT, /не поддакивай автоматически/iu);
});

test("length instruction defines 444 as a hard ceiling rather than a target", () => {
  assert.match(MIB_CONVERSATION_LENGTH_RULE, /444/);
  assert.match(MIB_CONVERSATION_LENGTH_RULE, /максимум, а не целевой объём/iu);
});
