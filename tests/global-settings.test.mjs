import test from "node:test";
import assert from "node:assert/strict";
import {
  GLOBAL_SETTING_CATALOG,
  getGlobalSetting,
  validateGlobalSetting,
} from "../src/global-settings.js";

test("global settings expose only the two bounded Creator controls", () => {
  assert.deepEqual(Object.keys(GLOBAL_SETTING_CATALOG).sort(), [
    "context_message_limit",
    "response_delay_seconds",
  ]);
  assert.equal(validateGlobalSetting("response_delay_seconds", 7), 7);
  assert.equal(validateGlobalSetting("response_delay_seconds", 0), 0);
  assert.equal(validateGlobalSetting("response_delay_seconds", 15), 15);
  assert.equal(validateGlobalSetting("response_delay_seconds", 16), null);
  assert.equal(validateGlobalSetting("response_delay_seconds", -1), null);
  assert.equal(validateGlobalSetting("response_delay_seconds", 2.5), null);
  assert.equal(validateGlobalSetting("context_message_limit", 50), 50);
  assert.equal(validateGlobalSetting("context_message_limit", 20), 20);
  assert.equal(validateGlobalSetting("context_message_limit", 100), 100);
  assert.equal(validateGlobalSetting("context_message_limit", 19), null);
  assert.equal(validateGlobalSetting("context_message_limit", 101), null);
  assert.equal(validateGlobalSetting("retention_limit", 100), null);
});

test("global settings fall back to safe defaults on absent or invalid rows", async () => {
  const missingDb = { prepare() { return { bind() { return this; }, async first() { return null; } }; } };
  assert.equal(await getGlobalSetting(missingDb, "response_delay_seconds"), 7);
  assert.equal(await getGlobalSetting(missingDb, "context_message_limit"), 50);

  const invalidDb = { prepare() { return { bind() { return this; }, async first() { return { setting_value: 999 }; } }; } };
  assert.equal(await getGlobalSetting(invalidDb, "response_delay_seconds"), 7);
  assert.equal(await getGlobalSetting(invalidDb, "context_message_limit"), 50);

  const validDb = { prepare() { return { bind(key) { return { async first() { return { setting_value: key === "response_delay_seconds" ? 12 : 75 }; } }; } }; } };
  assert.equal(await getGlobalSetting(validDb, "response_delay_seconds"), 12);
  assert.equal(await getGlobalSetting(validDb, "context_message_limit"), 75);

  const unavailableDb = { prepare() { throw new Error("database unavailable"); } };
  assert.equal(await getGlobalSetting(unavailableDb, "response_delay_seconds"), 7);
});
