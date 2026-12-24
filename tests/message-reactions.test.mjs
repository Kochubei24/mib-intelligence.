import test from "node:test";
import assert from "node:assert/strict";
import {
  CREATOR_REACTION_EMOJIS,
  normalizeCreatorReaction,
} from "../src/message-reactions.js";

test("reaction choices are unique, non-empty emoji strings", () => {
  assert.ok(CREATOR_REACTION_EMOJIS.length >= 8);
  assert.equal(new Set(CREATOR_REACTION_EMOJIS).size, CREATOR_REACTION_EMOJIS.length);
  assert.ok(CREATOR_REACTION_EMOJIS.every(value => typeof value === "string" && value.length > 0));
});

test("accepts the supported emoji and normalizes surrounding whitespace", () => {
  assert.deepEqual(normalizeCreatorReaction("👍"), { valid: true, emoji: "👍" });
  assert.deepEqual(normalizeCreatorReaction(" ❤️ "), { valid: true, emoji: "❤️" });
});

test("null clears the reaction while unsupported values are rejected", () => {
  assert.deepEqual(normalizeCreatorReaction(null), { valid: true, emoji: null });
  assert.equal(normalizeCreatorReaction(undefined).valid, false);
  assert.equal(normalizeCreatorReaction("not-an-emoji").valid, false);
  assert.equal(normalizeCreatorReaction("⭐").valid, false);
  assert.equal(normalizeCreatorReaction(["👍"]).valid, false);
});
