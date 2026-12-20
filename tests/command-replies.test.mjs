import test from "node:test";
import assert from "node:assert/strict";
import { parseTelegramUpdateId } from "../src/telegram-identifiers.js";
import {
  COMMAND_REPLY_CATALOG,
  getCommandReply,
  normalizeCommandReplyTemplate,
  renderCommandReplyTemplate,
} from "../src/command-replies.js";

test("command reply catalog includes the core Creator-managed responses", () => {
  assert.ok(COMMAND_REPLY_CATALOG.help_text);
  assert.ok(COMMAND_REPLY_CATALOG.whoami);
  for (const command of ["start", "help", "whoami"]) {
    assert.ok(COMMAND_REPLY_CATALOG["private_" + command + "_allowed"]);
    assert.ok(COMMAND_REPLY_CATALOG["private_" + command + "_unallowed"]);
  }
  assert.ok(COMMAND_REPLY_CATALOG.authorize_success);
  assert.ok(COMMAND_REPLY_CATALOG.revoke_success);
});

test("catalog covers editable fixed replies for every command family", () => {
  for (const key of ["help_text","whoami","private_start_allowed","private_start_unallowed","private_help_allowed","private_help_unallowed","private_whoami_allowed","private_whoami_unallowed","authorize_success","revoke_success","block_usage","block_creator_protected","block_success","unblock_usage","unblock_success","unblock_missing","blocked_empty","blocked_heading","blocked_footer","deliveries_empty","deliveries_heading","deliveries_retry_hint","deliveries_cancel_hint","deliveries_order_hint","delivery_retry_success","delivery_retry_usage","delivery_retry_missing","delivery_cancel_success","delivery_cancel_usage","delivery_cancel_missing","chat_migrations_empty","chat_migrations_heading","gemini_status_heading","gemini_status_api_label","gemini_status_generation_label","gemini_status_stage_skipped","gemini_status_stage_ok","gemini_status_stage_error","gemini_status_unconfigured","gemini_status_success","gemini_status_failure","allow_usage","allow_success","deny_usage","deny_success","deny_missing","users_empty","users_heading","users_footer","access_empty","access_heading","access_footer","id_success","id_unresolvable","id_usage","stats_period_format","stats_date_range","summary_period_format","summary_date_range","ask_usage","search_usage","history_failure_source_changed","history_failure_technical","processing_deadline","technical_failure","stats_report_heading","stats_top_heading","stats_empty","users_row","blocked_row","access_row","access_missing_title","deliveries_row","deliveries_reason_missing","chat_migrations_row","chat_migrations_pending_reason","stats_participant_row","stats_participant_missing_name","gemini_status_reason_missing","gemini_status_stage_name_unknown","gemini_status_http_status_missing","gemini_status_stage_detail_missing","gemini_status_failure_unknown","gemini_status_stage_error_detail","gemini_status_network_failure_detail","execution_failed_uncertain","chat_title_missing","private_chat_title","whoami_id_unavailable","skill_ai_unavailable","skill_chat_data_unavailable","skill_not_configured","ai_answer_empty","history_analysis_already_sent","history_analysis_failed","history_analysis_running","history_analysis_no_messages","history_analysis_acknowledged","history_answer_empty","history_answer_invalid","summary_empty","summary_answer_invalid","summary_report","outgoing_answer_blocked","ai_unavailable"]) assert.ok(COMMAND_REPLY_CATALOG[key], key);
});

test("every catalog default is valid under the same rules as saved templates", () => {
  const entries = Object.entries(COMMAND_REPLY_CATALOG);
  assert.equal(entries.length, 105);
  for (const [key, definition] of entries) {
    assert.ok(definition.label, key);
    assert.ok(definition.description, key);
    assert.equal(
      normalizeCommandReplyTemplate(definition.defaults.template, key),
      definition.defaults.template,
      key,
    );
    assert.equal(typeof renderCommandReplyTemplate(definition.defaults.template, definition.defaults.variables), "string", key);
  }
  const statsHeader = renderCommandReplyTemplate(
    COMMAND_REPLY_CATALOG.stats_report_heading.defaults.template,
    { period_label: "за последние 24 часа", total_messages: 12, active_participants: 3 },
  );
  assert.ok(statsHeader.includes("\n"));
  assert.equal(statsHeader.includes("\\n"), false);
});

test("Telegram update IDs accept only bounded decimal values", () => {
  assert.equal(parseTelegramUpdateId("0"), 0);
  assert.equal(parseTelegramUpdateId("1234567890123456"), 1234567890123456);
  assert.equal(parseTelegramUpdateId("12345678901234567"), null);
  assert.equal(parseTelegramUpdateId("abc"), null);
  assert.equal(parseTelegramUpdateId("12x3"), null);
  assert.equal(parseTelegramUpdateId("123.4"), null);
});

test("command reply templates accept only approved variables and balanced safe tags", () => {
  assert.equal(normalizeCommandReplyTemplate("<b>Hello {user_id}</b>", "whoami"), "<b>Hello {user_id}</b>");
  assert.equal(normalizeCommandReplyTemplate("<b>Hello</i>", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("<script>bad</script>", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("Hello {chat_title}", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("Hello {unknown}", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("   ", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("x".repeat(3501), "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("5 < 6", "whoami"), null);
  assert.equal(normalizeCommandReplyTemplate("Unclosed <", "whoami"), null);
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

test("summary report formatting escapes Gemini output before inserting it into the Creator template", () => {
  const rendered = renderCommandReplyTemplate(
    COMMAND_REPLY_CATALOG.summary_report.defaults.template,
    { period_label: "за сегодня", summary_text: "<b>непроверенный текст</b>" },
  );
  assert.ok(rendered.includes("&lt;b&gt;непроверенный текст&lt;/b&gt;"));
  assert.equal(rendered.includes("<b>непроверенный текст</b>"), false);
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
