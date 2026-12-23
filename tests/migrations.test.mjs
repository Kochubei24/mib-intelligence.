import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { initializePostgresDatabase, MIGRATION_ASSETS } from "../src/postgres-db.js";

test("text-only memory migration consolidates human and MIB messages", async () => {
  const sql = await readFile(new URL("../migrations/002_text_only_memory.sql", import.meta.url), "utf8");

  assert.match(sql, /ALTER TABLE messages RENAME TO messages_legacy_001/);
  assert.match(sql, /ALTER TABLE bot_messages RENAME TO bot_messages_legacy_001/);
  assert.ok(sql.includes("CASE WHEN authorized.chat_id IS NOT NULL THEN authorized.chat_type ELSE 'private' END"));
  assert.ok(sql.includes("LEFT JOIN authorized_chats AS authorized"));
  assert.match(sql, /sender_type TEXT NOT NULL CHECK \(sender_type IN \('user', 'bot'\)\)/);
  assert.match(sql, /WHERE text IS NOT NULL\s+AND btrim\(text\) <> ''/);
  assert.match(sql, /text !~ '\^\[\[:space:\]\]\*\//);
  assert.match(sql, /content_kind IN \('text', 'caption'\)/);
  assert.ok(sql.includes("COALESCE(to_jsonb(messages_legacy_001)->>'content_type', 'text')"));
  assert.ok(sql.includes("COALESCE(to_jsonb(messages_legacy_001)->>'is_edited', '0') IN ('1', 'true', 't', 'yes')"));
  assert.match(sql, /ON DELETE CASCADE/);
  assert.match(sql, /ranked\.position > 25000/);
  assert.match(sql, /DROP TABLE messages_legacy_001/);
  assert.match(sql, /DROP TABLE bot_messages_legacy_001/);
  assert.doesNotMatch(sql, /media_file_id|file_id|file_size|media_url/i);

  const workerSql = await readFile(new URL("../migrations/003_thematic_memory_worker.sql", import.meta.url), "utf8");
  assert.match(workerSql, /processing_token TEXT/);
  assert.match(workerSql, /processing_until TIMESTAMPTZ/);
});

test("migration assets enumerate every versioned SQL file for Nitro bundling", () => {
  assert.deepEqual(
    MIGRATION_ASSETS.map(asset => asset.version),
    ["001_postgres.sql", "002_text_only_memory.sql", "003_thematic_memory_worker.sql", "004_history_analysis_jobs.sql", "005_history_analysis_delivery.sql", "006_history_analysis_failure_notifications.sql", "007_history_workflow_start_retries.sql", "008_history_analysis_processing_lock.sql", "009_ignored_telegram_updates.sql", "010_telegram_update_receipts.sql", "011_pending_thematic_memory.sql", "012_telegram_response_delivery.sql", "013_history_notification_delivery.sql", "014_telegram_update_tasks.sql", "015_telegram_delivery_retry_schedule.sql", "016_history_analysis_execution_generation.sql", "017_absolute_request_deadlines.sql", "018_personality_memory.sql", "019_telegram_delivery_and_chat_migration.sql", "020_control_center_community_controls.sql", "021_control_center_operations_journal.sql", "022_command_reply_templates.sql", "023_control_center_security_settings.sql", "024_personality_profile_revisions.sql", "025_daily_learning.sql", "026_manual_memory_learning.sql", "027_per_community_slash_commands.sql", "028_history_analysis_topic_catalog.sql", "029_history_analysis_topic_selections.sql", "030_profile_evidence_reconciliation.sql", "031_participant_interaction_events.sql", "032_chat_scoped_memory_migration_cascades.sql", "033_agent_lab_execution_leases.sql", "034_agent_lab_full_text_search.sql", "035_agent_lab_trigram_search.sql", "036_agent_lab_gemini_dispatcher.sql"],
  );
});

test("Agent Lab lease and search migrations are applied only on its protected Preview branch", async () => {
  const applied = new Set();
  const client = {
    async query(sql, params = []) {
      const statement = String(sql).trim();
      if (statement.startsWith("SELECT version FROM schema_migrations")) {
        return { rowCount: applied.has(params[0]) ? 1 : 0, rows: [] };
      }
      if (statement.startsWith("INSERT INTO schema_migrations")) {
        applied.add(params[0]);
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const db = { pool: { async connect() { return client; } } };

  await initializePostgresDatabase(db, { VERCEL_ENV: "production", AGENT_LAB_ENABLED: "1" });
  assert.equal(applied.has("033_agent_lab_execution_leases.sql"), false);
  assert.equal(applied.has("034_agent_lab_full_text_search.sql"), false);
  assert.equal(applied.has("035_agent_lab_trigram_search.sql"), false);
  assert.equal(applied.has("036_agent_lab_gemini_dispatcher.sql"), false);

  await initializePostgresDatabase(db, {
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_REF: "feat/agent-core-preview-lab",
    AGENT_LAB_ENABLED: "1",
  });
  assert.equal(applied.has("033_agent_lab_execution_leases.sql"), true);
  assert.equal(applied.has("034_agent_lab_full_text_search.sql"), true);
  assert.equal(applied.has("035_agent_lab_trigram_search.sql"), true);
  assert.equal(applied.has("036_agent_lab_gemini_dispatcher.sql"), true);

  await initializePostgresDatabase(db, {
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_REF: "feat/another-branch",
    AGENT_LAB_ENABLED: "1",
  });
  assert.equal(applied.has("033_agent_lab_execution_leases.sql"), true);
});

test("migration runner applies ordered migrations once under a transaction", async () => {
  const applied = new Set();
  const migrationScripts = [];
  const statements = [];
  const client = {
    async query(sql, params = []) {
      const statement = String(sql).trim();
      statements.push(statement);
      if (statement.startsWith("SELECT version FROM schema_migrations")) {
        return { rowCount: applied.has(params[0]) ? 1 : 0, rows: [] };
      }
      if (statement.startsWith("INSERT INTO schema_migrations")) {
        applied.add(params[0]);
        return { rowCount: 1, rows: [] };
      }
      if (statement.startsWith("-- PostgreSQL schema") || statement.startsWith("-- Unify human") || statement.startsWith("-- Per-chat lease") || statement.startsWith("CREATE TABLE history_analysis_jobs") || statement.startsWith("CREATE TABLE history_analysis_job_deliveries") || statement.startsWith("CREATE TABLE history_analysis_job_notifications") || statement.startsWith("ALTER TABLE history_analysis_jobs") || statement.startsWith("CREATE TABLE IF NOT EXISTS mib_ignored_telegram_updates") || statement.startsWith("ALTER TABLE mib_ignored_telegram_updates") || statement.startsWith("ALTER TABLE chat_memory_state") || statement.startsWith("ALTER TABLE mib_telegram_update_receipts") || statement.startsWith("ALTER TABLE history_analysis_job_notifications") || statement.startsWith("CREATE TABLE mib_telegram_update_tasks") || statement.startsWith("ALTER TABLE mib_telegram_update_tasks") || statement.startsWith("-- Absolute processing and delivery deadlines") || statement.startsWith("-- Long-lived participant profiles") || statement.startsWith("-- Preserve delivery payloads") || statement.startsWith("ALTER TABLE authorized_chats") || statement.startsWith("CREATE TABLE IF NOT EXISTS control_audit_events") || statement.startsWith("-- Durable operational journal") || statement.startsWith("-- Creator-editable command response templates") || statement.startsWith("CREATE TABLE IF NOT EXISTS control_sessions") || statement.startsWith("CREATE TABLE IF NOT EXISTS control_global_settings") || statement.startsWith("CREATE TABLE IF NOT EXISTS participant_profile_revisions") || statement.startsWith("CREATE TABLE IF NOT EXISTS daily_learning_runs") || statement.startsWith("-- Disable automatic Gemini memory learning") || statement.startsWith("-- Per-community slash-command controls") || statement.startsWith("-- Short-lived, per-requester topic catalogs") || statement.startsWith("-- Remember the most recently selected history topic") || statement.startsWith("-- Record profile changes caused by editing or removing source messages") || statement.startsWith("-- Each authorized group has an explicit interaction-observation boundary.") || statement.startsWith("-- Durable, text-free evidence of explicit user-to-user Telegram replies.") || statement.startsWith("-- Keep post-019 chat-scoped memory records attached")) {
        migrationScripts.push(statement);
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const db = { pool: { async connect() { return client; } } };

  await initializePostgresDatabase(db);
  assert.deepEqual([...applied], ["001_postgres.sql", "002_text_only_memory.sql", "003_thematic_memory_worker.sql", "004_history_analysis_jobs.sql", "005_history_analysis_delivery.sql", "006_history_analysis_failure_notifications.sql", "007_history_workflow_start_retries.sql", "008_history_analysis_processing_lock.sql", "009_ignored_telegram_updates.sql", "010_telegram_update_receipts.sql", "011_pending_thematic_memory.sql", "012_telegram_response_delivery.sql", "013_history_notification_delivery.sql", "014_telegram_update_tasks.sql", "015_telegram_delivery_retry_schedule.sql", "016_history_analysis_execution_generation.sql", "017_absolute_request_deadlines.sql", "018_personality_memory.sql", "019_telegram_delivery_and_chat_migration.sql", "020_control_center_community_controls.sql", "021_control_center_operations_journal.sql", "022_command_reply_templates.sql", "023_control_center_security_settings.sql", "024_personality_profile_revisions.sql", "025_daily_learning.sql", "026_manual_memory_learning.sql", "027_per_community_slash_commands.sql", "028_history_analysis_topic_catalog.sql", "029_history_analysis_topic_selections.sql", "030_profile_evidence_reconciliation.sql", "031_participant_interaction_events.sql", "032_chat_scoped_memory_migration_cascades.sql"]);
  assert.equal(migrationScripts.length, 32);
  const journalMigration = await readFile(new URL("../migrations/021_control_center_operations_journal.sql", import.meta.url), "utf8");
  assert.match(journalMigration, /CREATE TABLE mib_operation_events/);
  assert.match(journalMigration, /CREATE TRIGGER trg_log_mib_telegram_update_event/);
  assert.match(journalMigration, /CREATE TRIGGER trg_log_mib_history_job_event/);
  assert.match(journalMigration, /CREATE TRIGGER trg_log_mib_history_delivery_part_event/);
  assert.match(journalMigration, /CREATE TRIGGER trg_log_mib_history_notification_event/);
  assert.match(journalMigration, /CREATE TRIGGER trg_log_mib_control_audit_event/);
  const commandReplyMigration = await readFile(new URL("../migrations/022_command_reply_templates.sql", import.meta.url), "utf8");
  assert.match(commandReplyMigration, /CREATE TABLE command_reply_templates/);
  assert.match(commandReplyMigration, /command_reply_updated/);
  assert.match(commandReplyMigration, /CHECK \(action IN/);
  const securityMigration = await readFile(new URL("../migrations/023_control_center_security_settings.sql", import.meta.url), "utf8");
  assert.match(securityMigration, /CREATE TABLE IF NOT EXISTS control_sessions/);
  assert.match(securityMigration, /CREATE TABLE IF NOT EXISTS control_global_settings/);
  assert.match(securityMigration, /control_session_revoked/);
  assert.match(securityMigration, /global_setting_updated/);
  const profileRevisionMigration = await readFile(new URL("../migrations/024_personality_profile_revisions.sql", import.meta.url), "utf8");
  assert.match(profileRevisionMigration, /CREATE TABLE IF NOT EXISTS participant_profile_revisions/);
  assert.match(profileRevisionMigration, /profile_snapshot JSONB NOT NULL/);
  assert.match(profileRevisionMigration, /change_source IN/);
  assert.match(profileRevisionMigration, /participant_profile_edited/);
  const dailyLearningMigration = await readFile(new URL("../migrations/025_daily_learning.sql", import.meta.url), "utf8");
  assert.match(dailyLearningMigration, /CREATE TABLE IF NOT EXISTS daily_learning_runs/);
  assert.match(dailyLearningMigration, /CREATE TABLE IF NOT EXISTS daily_learning_chat_snapshots/);
  assert.match(dailyLearningMigration, /PRIMARY KEY \(learning_date, chat_id\)/);
  const manualMemoryMigration = await readFile(new URL("../migrations/026_manual_memory_learning.sql", import.meta.url), "utf8");
  assert.match(manualMemoryMigration, /UPDATE chat_personality_memory_state\s+SET needs_processing = FALSE/);
  assert.match(manualMemoryMigration, /UPDATE chat_memory_state\s+SET needs_processing = FALSE/);
  assert.doesNotMatch(manualMemoryMigration, /DELETE FROM (participant_profiles|memory_topics|messages)/i);
  assert.doesNotMatch(manualMemoryMigration, /SET last_processed_message_id\s*=/i);
  const topicCatalogMigration = await readFile(new URL("../migrations/028_history_analysis_topic_catalog.sql", import.meta.url), "utf8");
  assert.match(topicCatalogMigration, /ADD COLUMN analysis_mode TEXT NOT NULL DEFAULT 'full_report'/);
  assert.match(topicCatalogMigration, /ADD COLUMN topic_catalog JSONB/);
  assert.match(topicCatalogMigration, /ADD COLUMN topic_catalog_expires_at TIMESTAMPTZ/);
  assert.match(topicCatalogMigration, /idx_history_analysis_topic_catalog_sessions/);
  assert.match(topicCatalogMigration, /topic_catalog = NULL/);
  assert.match(topicCatalogMigration, /send_claimed_at = NULL/);
  const topicSelectionMigration = await readFile(new URL("../migrations/029_history_analysis_topic_selections.sql", import.meta.url), "utf8");
  assert.match(topicSelectionMigration, /CREATE TABLE history_analysis_topic_selections/);
  assert.match(topicSelectionMigration, /PRIMARY KEY \(chat_id, requester_user_id\)/);
  assert.match(topicSelectionMigration, /REFERENCES history_analysis_jobs\(id\) ON DELETE CASCADE/);
  assert.match(topicSelectionMigration, /idx_history_analysis_topic_selections_expiry/);
  const profileEvidenceMigration = await readFile(new URL("../migrations/030_profile_evidence_reconciliation.sql", import.meta.url), "utf8");
  assert.match(profileEvidenceMigration, /source_message_edited/);
  assert.match(profileEvidenceMigration, /source_message_removed/);
  const participantInteractionMigration = await readFile(new URL("../migrations/031_participant_interaction_events.sql", import.meta.url), "utf8");
  assert.match(participantInteractionMigration, /CREATE TABLE IF NOT EXISTS participant_interaction_journal_state/);
  assert.match(participantInteractionMigration, /REFERENCES authorized_chats\(chat_id\) ON UPDATE CASCADE ON DELETE CASCADE/);
  assert.match(participantInteractionMigration, /trg_start_participant_interaction_journal/);
  assert.match(participantInteractionMigration, /CREATE TABLE IF NOT EXISTS participant_interaction_events/);
  assert.match(participantInteractionMigration, /PRIMARY KEY \(chat_id, source_message_id, interaction_type\)/);
  assert.match(participantInteractionMigration, /actor_user_id BIGINT NOT NULL REFERENCES users\(user_id\) ON DELETE CASCADE/);
  assert.match(participantInteractionMigration, /target_user_id BIGINT NOT NULL REFERENCES users\(user_id\) ON DELETE CASCADE/);
  assert.doesNotMatch(participantInteractionMigration, /\btext\s+(?:TEXT|VARCHAR)/iu,
    "the durable interaction journal must not store message content");
  assert.doesNotMatch(participantInteractionMigration, /REFERENCES messages/i,
    "message retention must not cascade-delete durable interaction metadata");
  assert.match(participantInteractionMigration, /trg_purge_blocked_participant_interaction_events/);
  assert.match(participantInteractionMigration, /DELETE FROM participant_interaction_events AS event/);
  const chatScopedMigration = await readFile(new URL("../migrations/032_chat_scoped_memory_migration_cascades.sql", import.meta.url), "utf8");
  assert.match(chatScopedMigration, /participant_profile_revisions_chat_id_fkey[\s\S]*?ON DELETE CASCADE ON UPDATE CASCADE/);
  assert.match(chatScopedMigration, /daily_learning_chat_snapshots_chat_id_fkey[\s\S]*?ON DELETE CASCADE ON UPDATE CASCADE/);
  const communityCommandsMigration = await readFile(new URL("../migrations/027_per_community_slash_commands.sql", import.meta.url), "utf8");
  assert.match(communityCommandsMigration, /ADD COLUMN IF NOT EXISTS slash_commands_enabled BOOLEAN NOT NULL DEFAULT FALSE/);
  assert.match(communityCommandsMigration, /UPDATE authorized_chats\s+SET slash_commands_enabled = TRUE/);
  assert.match(communityCommandsMigration, /community_slash_commands_enabled/);
  assert.match(communityCommandsMigration, /community_slash_commands_disabled/);
  for (const existingAction of [
    "telegram_delivery_retried",
    "telegram_delivery_cancelled",
    "command_reply_updated",
    "control_session_revoked",
    "control_sessions_revoked",
    "global_setting_updated",
    "participant_profile_edited",
  ]) {
    assert.match(communityCommandsMigration, new RegExp(existingAction));
  }

  assert.ok(statements.includes("BEGIN"));
  assert.ok(statements.includes("COMMIT"));
  assert.ok(statements.some(statement => statement.includes("pg_advisory_xact_lock")));

  const appliedScriptCount = migrationScripts.length;
  await initializePostgresDatabase(db);
  assert.equal(migrationScripts.length, appliedScriptCount, "already applied migrations must not execute again");
  assert.equal(statements.filter(statement => statement === "BEGIN").length, 2);
  assert.equal(statements.filter(statement => statement === "COMMIT").length, 2);
});


test("Gemini dispatcher migration stays confined to the protected Agent Lab Preview branch", async () => {
  const sql = await readFile(
    new URL("../migrations/036_agent_lab_gemini_dispatcher.sql", import.meta.url),
    "utf8",
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS agent_lab_gemini_dispatch_requests/);
  assert.match(sql, /estimated_input_tokens INTEGER NOT NULL/);
  assert.match(sql, /actual_input_tokens INTEGER/);
  assert.match(sql, /lease_expires_at TIMESTAMPTZ/);
  assert.doesNotMatch(sql, /prompt_text|message_text|api_key|authorization/i);

  const applied = new Set();
  const client = {
    async query(statement, params = []) {
      const query = String(statement).trim();
      if (query.startsWith("SELECT version FROM schema_migrations")) {
        return { rowCount: applied.has(params[0]) ? 1 : 0, rows: [] };
      }
      if (query.startsWith("INSERT INTO schema_migrations")) {
        applied.add(params[0]);
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const db = { pool: { async connect() { return client; } } };

  await initializePostgresDatabase(db, {
    VERCEL_ENV: "production",
    VERCEL_GIT_COMMIT_REF: "feat/agent-core-preview-lab",
    AGENT_LAB_ENABLED: "1",
  });
  assert.equal(applied.has("036_agent_lab_gemini_dispatcher.sql"), false);

  await initializePostgresDatabase(db, {
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_REF: "feat/agent-core-preview-lab",
    AGENT_LAB_ENABLED: "1",
  });
  assert.equal(applied.has("036_agent_lab_gemini_dispatcher.sql"), true);
});
