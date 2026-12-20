import test from "node:test";
import assert from "node:assert/strict";
import {
  COMMAND_REPLY_CATALOG,
  getCommandReply,
  normalizeCommandReplyTemplate,
  renderCommandReplyTemplate,
} from "../src/command-replies.js";

test("command reply catalog covers the first Creator-managed command set", () => {
  assert.ok(COMMAND_REPLY_CATALOG.help_text);
  assert.ok(COMMAND_REPLY_CATALOG.whoami);
  for (const command of ["start", "help", "whoami"]) {
    assert.ok(COMMAND_REPLY_CATALOG["private_" + command + "_allowed"]);
    assert.ok(COMMAND_REPLY_CATALOG["private_" + command + "_unallowed"]);
  }
  assert.ok(COMMAND_REPLY_CATALOG.authorize_success);
  assert.ok(COMMAND_REPLY_CATALOG.revoke_success);
});

test("command reply templates accept only approved variables and balanced safe tags", () => {
  assert.equal(normalizeCommandReplyTemplate("<b>Hello {user_id}</b>", "whoami"), "<b>Hello {user_id}</b>");
  assert.equal(normalizeCommandReplyTemplate("<b>Hello</i>", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("<script>bad</script>", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("Hello {chat_title}", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("Hello {unknown}", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("   ", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("x".repeat(3501), "whoami"), null);
});

test("dynamic Telegram values are escaped before insertion into configured HTML", () => {
  assert.equal(
    renderCommandReplyTemplate("<b>{chat_title}</b> · <code>{chat_id}</code>", {
      chat_title: "<MIB & friends>",
      chat_id: "-100123",
    }),
    "<b>&lt;MIB &amp; friends&gt;</b> · <code>-100123</code>",
  );
});

test("authored ampersands are escaped for Telegram without double-escaping valid entities", () => {
  assert.equal(renderCommandReplyTemplate("MIB & friends &amp; allies"), "MIB &amp; friends &amp; allies");
});

test("database settings fall back to safe defaults if absent or unavailable", async () => {
  const emptyDb = { prepare() { return { bind() { return this; }, async first() { return null; } }; } };
  assert.equal(await getCommandReply(emptyDb, "whoami", { user_id: "123" }), "Твой Telegram ID: <code>123</code>");
  const unavailableDb = { prepare() { throw new Error("database unavailable"); } };
  assert.equal(await getCommandReply(unavailableDb, "whoami", { user_id: "456" }), "Твой Telegram ID: <code>456</code>");
});
