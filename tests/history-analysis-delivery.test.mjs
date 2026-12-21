import test from "node:test";
import assert from "node:assert/strict";
import { sendMessageWithHumanDelay } from "../src/index.js";

test("deferred history-analysis handoff sends no interim Telegram message", async () => {
  const env = {
    DB: {
      prepare() {
        throw new Error("empty deferred response must not read settings or send a message");
      },
    },
  };

  assert.equal(
    await sendMessageWithHumanDelay(env, -100123, null, 456, Date.now()),
    null,
  );
  assert.equal(
    await sendMessageWithHumanDelay(env, -100123, "", 456, Date.now()),
    null,
  );
  assert.equal(
    await sendMessageWithHumanDelay(env, -100123, "   ", 456, Date.now()),
    null,
  );
});
