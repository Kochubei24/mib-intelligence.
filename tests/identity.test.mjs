import test from "node:test";
import assert from "node:assert/strict";
import { isCreator } from "../src/identity.js";

test("recognizes the creator only by the configured Telegram ID", () => {
  assert.equal(isCreator({ from: { id: 123456 } }, { CREATOR_TELEGRAM_ID: "123456" }), true);
  assert.equal(isCreator({ from: { id: "123456" } }, { CREATOR_TELEGRAM_ID: 123456 }), true);
});

test("does not trust usernames, display names, or claims of creator status", () => {
  assert.equal(isCreator({ from: { id: 654321, username: "Kochubei24", first_name: "Творец" } }, { CREATOR_TELEGRAM_ID: "123456" }), false);
  assert.equal(isCreator({ from: { id: 654321, username: "creator" } }, { CREATOR_TELEGRAM_ID: "123456" }), false);
});

test("fails closed when creator identity is not configured or sender ID is absent", () => {
  assert.equal(isCreator({ from: { id: 123456 } }, {}), false);
  assert.equal(isCreator({ from: {} }, { CREATOR_TELEGRAM_ID: "123456" }), false);
  assert.equal(isCreator({ from: { id: 123456 } }, { CREATOR_TELEGRAM_ID: "" }), false);
});
