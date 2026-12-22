import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import {
  extractTelegramChatMigration, getPendingTelegramChatMigration, migrateTelegramGroupChat,
} from "../src/telegram-chat-migrations.js";

const databaseUrl = process.env.DATABASE_URL;

test("Telegram migration event recognises both old-group and new-supergroup service messages", () => {
  const oldId = "-123456789";
  const newId = "-1001234567890";
  assert.deepEqual(extractTelegramChatMigration({
    chat: { id: oldId, title: "Old group" },
    migrate_to_chat_id: newId,
  }), { oldChatId: oldId, newChatId: newId, title: "Old group" });
  assert.deepEqual(extractTelegramChatMigration({
    chat: { id: newId, title: "New supergroup" },
    migrate_from_chat_id: oldId,
  }), { oldChatId: oldId, newChatId: newId, title: "New supergroup" });
  assert.equal(extractTelegramChatMigration({ chat: { id: "-123" } }), null);
});

test("Telegram group migration cascades all dependent state and resumes a blocked response", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const suffix = BigInt(Date.now()) * 100n;
  const oldId = String(-(suffix + 11n));
  const newId = String(-(suffix + 1_000_000_000_000n + 11n));
  const userId = String(suffix + 17n);
  const targetUserId = String(suffix + 18n);
  const updateId = Number(Date.now() % 1_000_000_000) * 100 + 31;
  const jobId = randomUUID();
  const manualRequestId = randomUUID();
  let controlAuditId = null;
  const learningDate = new Date(Date.UTC(2100, 0, 1) + Number(suffix % 30000n) * 86400000)
    .toISOString().slice(0, 10);
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM daily_learning_runs WHERE learning_date = ?::date").bind(learningDate).run();
    await db.prepare("DELETE FROM mib_control_message_requests WHERE request_id = ?::uuid").bind(manualRequestId).run();
    await db.prepare("DELETE FROM control_audit_events WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM mib_operation_events WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(userId, targetUserId).run();

    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'group', 'Old group')").bind(oldId).run();
    await db.prepare("INSERT INTO users (user_id, first_name) VALUES (?, 'Migration tester'), (?, 'Reply target')")
      .bind(userId, targetUserId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'group', 'Old group', ?)"
    ).bind(oldId, userId).run();
    await db.prepare(
      "INSERT INTO daily_learning_runs (learning_date, deadline_at) VALUES (?::date, NOW() + INTERVAL '1 day')"
    ).bind(learningDate).run();
    await db.prepare(
      "INSERT INTO daily_learning_chat_snapshots (learning_date, chat_id, max_message_id) VALUES (?::date, ?, 101)"
    ).bind(learningDate, oldId).run();
    await db.prepare(
      "INSERT INTO mib_control_message_requests " +
      "(request_id, chat_id, actor_telegram_id, text_hash, status, telegram_message_id) " +
      "VALUES (?::uuid, ?, ?, ?, 'sent', 777)"
    ).bind(manualRequestId, oldId, userId, "a".repeat(64)).run();
    const controlAudit = await db.prepare(
      "INSERT INTO control_audit_events (actor_telegram_id, chat_id, action, details) " +
      "VALUES (?, ?, 'manual_message_sent', ?::jsonb) RETURNING id::text AS id"
    ).bind(userId, oldId, JSON.stringify({ migrationTestId: manualRequestId })).first();
    controlAuditId = String(controlAudit.id);
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 101, ?, 'user', NOW(), 'Migration source message', 'text')"
    ).bind(oldId, userId).run();
    await db.prepare(
      "INSERT INTO participant_interaction_events " +
      "(chat_id, source_message_id, target_message_id, actor_user_id, target_user_id, occurred_at) " +
      "VALUES (?, 101, 100, ?, ?, NOW())"
    ).bind(oldId, userId, targetUserId).run();
    await db.prepare(
      "INSERT INTO chat_daily_stats (chat_id, stat_date, total_messages, text_messages, caption_messages, unique_users) " +
      "VALUES (?, CURRENT_DATE, 1, 1, 0, 1)"
    ).bind(oldId).run();
    await db.prepare(
      "INSERT INTO user_daily_stats (chat_id, user_id, stat_date, total_messages, text_messages, caption_messages) " +
      "VALUES (?, ?, CURRENT_DATE, 1, 1, 0)"
    ).bind(oldId, userId).run();
    const topic = await db.prepare(
      "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status) " +
      "VALUES (?, 'migration-topic', 'Migration topic', 'summary', 'active') RETURNING id"
    ).bind(oldId).first();
    await db.prepare(
      "INSERT INTO memory_topic_messages (chat_id, topic_id, message_id) VALUES (?, ?, 101)"
    ).bind(oldId, topic.id).run();
    await db.prepare("INSERT INTO chat_memory_state (chat_id, last_processed_message_id) VALUES (?, 101)").bind(oldId).run();
    await db.prepare(
      "INSERT INTO participant_profiles (chat_id, user_id, profile) VALUES (?, ?, '{\"self_reported\":[]}'::jsonb)"
    ).bind(oldId, userId).run();
    await db.prepare(
      "INSERT INTO participant_profile_revisions " +
      "(chat_id, user_id, revision, profile_snapshot, change_source, change_note) " +
      "VALUES (?, ?, 1, ?::jsonb, 'baseline', 'Telegram migration test')"
    ).bind(oldId, userId, JSON.stringify({ self_reported: [] })).run();
    await db.prepare(
      "INSERT INTO chat_personality_memory_state (chat_id, last_processed_message_id) VALUES (?, 101)"
    ).bind(oldId).run();
    await db.prepare(
      "INSERT INTO history_analysis_jobs (id, chat_id, request_message_id, requester_user_id, question, status, processing_deadline_at) " +
      "VALUES (?, ?, 200, ?, '', 'failed', NOW() - INTERVAL '1 hour')"
    ).bind(jobId, oldId, userId).run();
    await db.prepare(
      "INSERT INTO history_analysis_job_messages (job_id, ordinal, chat_id, message_id) VALUES (?, 1, ?, 101)"
    ).bind(jobId, oldId).run();
    await db.prepare(
      "INSERT INTO history_analysis_topic_selections " +
      "(chat_id, requester_user_id, job_id, topic_number, expires_at) " +
      "VALUES (?, ?, ?, 1, NOW() + INTERVAL '1 hour')"
    ).bind(oldId, userId, jobId).run();

    await db.prepare(
      "INSERT INTO mib_telegram_update_receipts (update_id, status, lease_until) VALUES (?, 'processing', NOW() + INTERVAL '1 hour')"
    ).bind(updateId).run();
    await db.prepare(
      "INSERT INTO mib_telegram_update_tasks (update_id, chat_id, command_name, status, response_parts, next_part_index, " +
      "delivery_deadline_at, last_error) VALUES (?, ?, 'search', 'blocked', '[\"first\",\"second\"]'::jsonb, 1, NOW() - INTERVAL '1 hour', ?)"
    ).bind(updateId, oldId, JSON.stringify({ type: "telegram_api", migrateToChatId: Number(newId) })).run();

    const migrated = await migrateTelegramGroupChat(db, oldId, newId, { title: "New supergroup" });
    assert.equal(migrated.status, "migrated");
    assert.equal(await db.prepare("SELECT chat_id FROM chats WHERE chat_id = ?").bind(oldId).first(), null);
    assert.ok(await db.prepare("SELECT chat_id FROM chats WHERE chat_id = ? AND chat_type = 'supergroup'").bind(newId).first());
    assert.ok(await db.prepare("SELECT chat_id FROM authorized_chats WHERE chat_id = ? AND chat_type = 'supergroup'").bind(newId).first());
    assert.ok(await db.prepare("SELECT chat_id FROM participant_interaction_journal_state WHERE chat_id = ?").bind(newId).first(),
      "the interaction journal coverage boundary must follow the migrated chat ID");
    const migratedInteraction = await db.prepare(
      "SELECT chat_id::text AS chat_id, source_message_id::text AS source_message_id, " +
      "target_message_id::text AS target_message_id, actor_user_id::text AS actor_user_id, " +
      "target_user_id::text AS target_user_id FROM participant_interaction_events " +
      "WHERE chat_id = ? AND source_message_id = 101"
    ).bind(newId).first();
    assert.deepEqual(migratedInteraction, {
      chat_id: newId,
      source_message_id: "101",
      target_message_id: "100",
      actor_user_id: userId,
      target_user_id: targetUserId,
    }, "durable interaction events must follow the migrated chat ID");
    assert.equal(await db.prepare(
      "SELECT 1 FROM participant_interaction_events WHERE chat_id = ?"
    ).bind(oldId).first(), null, "the old chat ID must no longer own interaction events");
    const migratedRevision = await db.prepare(
      "SELECT chat_id::text AS chat_id, revision FROM participant_profile_revisions WHERE chat_id = ? AND user_id = ?"
    ).bind(newId, userId).first();
    assert.deepEqual(migratedRevision, { chat_id: newId, revision: 1 },
      "profile revision history must follow the migrated chat ID");
    const migratedLearningSnapshot = await db.prepare(
      "SELECT chat_id::text AS chat_id, max_message_id::text AS max_message_id FROM daily_learning_chat_snapshots " +
      "WHERE learning_date = ?::date"
    ).bind(learningDate).first();
    assert.deepEqual(migratedLearningSnapshot, { chat_id: newId, max_message_id: "101" },
      "daily-learning snapshots must follow the migrated authorized chat ID");
    const migratedManualRequest = await db.prepare(
      "SELECT chat_id::text AS chat_id, status, telegram_message_id::text AS telegram_message_id " +
      "FROM mib_control_message_requests WHERE request_id = ?::uuid"
    ).bind(manualRequestId).first();
    assert.deepEqual(migratedManualRequest, {
      chat_id: newId, status: "sent", telegram_message_id: "777",
    }, "manual-message idempotency records must follow the migrated chat ID");
    const migratedControlAudit = await db.prepare(
      "SELECT chat_id::text AS chat_id FROM control_audit_events WHERE id = ?::bigint"
    ).bind(controlAuditId).first();
    assert.deepEqual(migratedControlAudit, { chat_id: newId },
      "Creator audit events must follow the migrated chat ID");
    const migratedOperationAudit = await db.prepare(
      "SELECT chat_id::text AS chat_id FROM mib_operation_events " +
      "WHERE event_source = 'control' AND entity_id = ?"
    ).bind(controlAuditId).first();
    assert.deepEqual(migratedOperationAudit, { chat_id: newId },
      "operational audit events must remain visible under the migrated chat ID");
    for (const table of [
      "messages", "chat_daily_stats", "user_daily_stats", "memory_topics", "memory_topic_messages",
      "chat_memory_state", "participant_profiles", "chat_personality_memory_state",
      "history_analysis_jobs", "history_analysis_job_messages", "history_analysis_topic_selections",
      "participant_interaction_events", "participant_profile_revisions", "daily_learning_chat_snapshots",
      "mib_control_message_requests", "control_audit_events", "mib_operation_events",
    ]) {
      assert.ok(await db.prepare(`SELECT 1 FROM ${table} WHERE chat_id = ? LIMIT 1`).bind(newId).first(), table + " must be migrated");
    }
    const task = await db.prepare(
      "SELECT chat_id, status, response_parts, next_part_index FROM mib_telegram_update_tasks WHERE update_id = ?"
    ).bind(updateId).first();
    assert.equal(String(task.chat_id), newId);
    assert.equal(task.status, "prepared");
    assert.deepEqual(task.response_parts, ["first", "second"]);
    assert.equal(task.next_part_index, 1);
    assert.equal((await migrateTelegramGroupChat(db, oldId, newId)).status, "already_completed");
    assert.equal(await getPendingTelegramChatMigration(db, oldId), null);
  } finally {
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run().catch(() => {});
    await db.prepare("DELETE FROM daily_learning_runs WHERE learning_date = ?::date").bind(learningDate).run().catch(() => {});
    await db.prepare("DELETE FROM mib_control_message_requests WHERE request_id = ?::uuid").bind(manualRequestId).run().catch(() => {});
    if (controlAuditId) {
      await db.prepare("DELETE FROM control_audit_events WHERE id = ?::bigint").bind(controlAuditId).run().catch(() => {});
      await db.prepare("DELETE FROM mib_operation_events WHERE event_source = 'control' AND entity_id = ?").bind(controlAuditId).run().catch(() => {});
    }
    await db.prepare("DELETE FROM mib_control_message_requests WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM control_audit_events WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_operation_events WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(userId, targetUserId).run().catch(() => {});
    await db.close();
  }
});

test("Telegram group migration preserves a destination that only retains durable interaction metadata", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const suffix = BigInt(Date.now()) * 100n;
  const oldId = String(-(suffix + 21n));
  const newId = String(-(suffix + 2_000_000_000_000n + 21n));
  const userId = String(suffix + 27n);
  const targetUserId = String(suffix + 28n);
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(userId, targetUserId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'group', 'Old')").bind(oldId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Destination')").bind(newId).run();
    await db.prepare("INSERT INTO users (user_id, first_name) VALUES (?, 'Collision tester'), (?, 'Reply target')")
      .bind(userId, targetUserId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 101, ?, 'user', NOW(), 'Old history', 'text')"
    ).bind(oldId, userId).run();
    await db.prepare(
      "INSERT INTO participant_interaction_events " +
      "(chat_id, source_message_id, target_message_id, actor_user_id, target_user_id, occurred_at) " +
      "VALUES (?, 901, 900, ?, ?, NOW())"
    ).bind(newId, userId, targetUserId).run();
    const result = await migrateTelegramGroupChat(db, oldId, newId);
    assert.deepEqual(result, { status: "conflict", reason: "destination_contains_data" });
    assert.ok(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(oldId).first());
    assert.ok(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(newId).first());
    assert.equal((await db.prepare("SELECT text FROM messages WHERE chat_id = ? AND message_id = 101").bind(oldId).first()).text, "Old history");
    assert.equal(await db.prepare("SELECT 1 FROM messages WHERE chat_id = ?").bind(newId).first(), null);
    const preservedInteraction = await db.prepare(
      "SELECT source_message_id::text AS source_message_id, target_message_id::text AS target_message_id " +
      "FROM participant_interaction_events WHERE chat_id = ?"
    ).bind(newId).first();
    assert.deepEqual(preservedInteraction, {
      source_message_id: "901",
      target_message_id: "900",
    }, "destination-only durable interaction metadata must trigger a migration conflict, not be cascaded away");
    assert.ok(await getPendingTelegramChatMigration(db, oldId));
    assert.ok(await getPendingTelegramChatMigration(db, newId));
  } finally {
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(userId, targetUserId).run().catch(() => {});
    await db.close();
  }
});


test("Telegram group migration preserves destination-only participant profile revisions", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const suffix = BigInt(Date.now()) * 100n;
  const oldId = String(-(suffix + 31n));
  const newId = String(-(suffix + 3_000_000_000_000n + 31n));
  const userId = String(suffix + 37n);
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'group', 'Old')").bind(oldId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Destination')").bind(newId).run();
    await db.prepare("INSERT INTO users (user_id, first_name) VALUES (?, 'Revision owner')").bind(userId).run();
    await db.prepare(
      "INSERT INTO participant_profile_revisions " +
      "(chat_id, user_id, revision, profile_snapshot, change_source, change_note) " +
      "VALUES (?, ?, 1, ?::jsonb, 'baseline', 'Destination-only revision')"
    ).bind(newId, userId, JSON.stringify({ self_reported: [] })).run();

    const result = await migrateTelegramGroupChat(db, oldId, newId);
    assert.deepEqual(result, { status: "conflict", reason: "destination_contains_data" });
    assert.ok(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(oldId).first());
    assert.ok(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(newId).first());
    const revision = await db.prepare(
      "SELECT chat_id::text AS chat_id, revision, change_note FROM participant_profile_revisions " +
      "WHERE chat_id = ? AND user_id = ?"
    ).bind(newId, userId).first();
    assert.deepEqual(revision, {
      chat_id: newId,
      revision: 1,
      change_note: "Destination-only revision",
    }, "destination-only profile revision history must prevent automatic chat merge");
  } finally {
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close();
  }
});


test("Telegram group migration waits for an active Creator manual-message send", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const suffix = BigInt(Date.now()) * 100n;
  const oldId = String(-(suffix + 41n));
  const newId = String(-(suffix + 4_000_000_000_000n + 41n));
  const userId = String(suffix + 47n);
  const requestId = randomUUID();
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM mib_control_message_requests WHERE request_id = ?::uuid").bind(requestId).run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'group', 'Manual-send race')").bind(oldId).run();
    await db.prepare("INSERT INTO users (user_id, first_name) VALUES (?, 'Manual sender')").bind(userId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'group', 'Manual-send race', ?)"
    ).bind(oldId, userId).run();
    await db.prepare(
      "INSERT INTO mib_control_message_requests " +
      "(request_id, chat_id, actor_telegram_id, text_hash, status) " +
      "VALUES (?::uuid, ?, ?, ?, 'sending')"
    ).bind(requestId, oldId, userId, "b".repeat(64)).run();

    const result = await migrateTelegramGroupChat(db, oldId, newId);
    assert.deepEqual(result, { status: "busy", reason: "active_manual_message" });
    assert.ok(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(oldId).first());
    assert.equal(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(newId).first(), null);
    const request = await db.prepare(
      "SELECT chat_id::text AS chat_id, status FROM mib_control_message_requests WHERE request_id = ?::uuid"
    ).bind(requestId).first();
    assert.deepEqual(request, { chat_id: oldId, status: "sending" });
    assert.ok(await getPendingTelegramChatMigration(db, oldId));
  } finally {
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_control_message_requests WHERE request_id = ?::uuid").bind(requestId).run().catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close();
  }
});


test("Telegram group migration preserves destination-only manual-message idempotency records", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const suffix = BigInt(Date.now()) * 100n;
  const oldId = String(-(suffix + 51n));
  const newId = String(-(suffix + 5_000_000_000_000n + 51n));
  const requestId = randomUUID();
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM mib_control_message_requests WHERE request_id = ?::uuid").bind(requestId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'group', 'Old')").bind(oldId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Destination')").bind(newId).run();
    await db.prepare(
      "INSERT INTO mib_control_message_requests " +
      "(request_id, chat_id, actor_telegram_id, text_hash, status) " +
      "VALUES (?::uuid, ?, 123, ?, 'sent')"
    ).bind(requestId, newId, "c".repeat(64)).run();

    const result = await migrateTelegramGroupChat(db, oldId, newId);
    assert.deepEqual(result, { status: "conflict", reason: "destination_contains_data" });
    const request = await db.prepare(
      "SELECT chat_id::text AS chat_id, status FROM mib_control_message_requests WHERE request_id = ?::uuid"
    ).bind(requestId).first();
    assert.deepEqual(request, { chat_id: newId, status: "sent" });
  } finally {
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_control_message_requests WHERE request_id = ?::uuid").bind(requestId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.close();
  }
});


test("Telegram group migration refuses destination task state even without a destination chat row", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const suffix = BigInt(Date.now()) * 100n;
  const oldId = String(-(suffix + 61n));
  const newId = String(-(suffix + 6_000_000_000_000n + 61n));
  const updateId = Number(Date.now() % 1_000_000_000) * 100 + 73;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'group', 'Old')").bind(oldId).run();
    await db.prepare(
      "INSERT INTO mib_telegram_update_receipts (update_id, status, lease_until) " +
      "VALUES (?, 'completed', NULL)"
    ).bind(updateId).run();
    await db.prepare(
      "INSERT INTO mib_telegram_update_tasks " +
      "(update_id, chat_id, command_name, status, response_parts, next_part_index, telegram_message_ids) " +
      "VALUES (?, ?, 'search', 'blocked', jsonb_build_array('previous'), 0, '[]'::jsonb)"
    ).bind(updateId, newId).run();

    const result = await migrateTelegramGroupChat(db, oldId, newId);
    assert.deepEqual(result, { status: "conflict", reason: "destination_contains_data" });
    assert.ok(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(oldId).first());
    assert.equal(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(newId).first(), null,
      "the destination has task metadata but deliberately no chats row");
    const preservedTask = await db.prepare(
      "SELECT chat_id::text AS chat_id, status, response_parts FROM mib_telegram_update_tasks WHERE update_id = ?"
    ).bind(updateId).first();
    assert.deepEqual(preservedTask, {
      chat_id: newId, status: "blocked", response_parts: ["previous"],
    }, "destination task state must be preserved instead of merged into the old chat");
  } finally {
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.close();
  }
});


test("Telegram group migration waits for an active shared thematic/personality memory lease", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const suffix = BigInt(Date.now()) * 100n;
  const oldId = String(-(suffix + 71n));
  const newId = String(-(suffix + 7_000_000_000_000n + 71n));
  const token = randomUUID();
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'group', 'Memory lease race')").bind(oldId).run();
    await db.prepare(
      "INSERT INTO chat_memory_state (chat_id, processing_token, processing_until, needs_rebuild) " +
      "VALUES (?, ?, NOW() + INTERVAL '5 minutes', TRUE)"
    ).bind(oldId, token).run();

    const result = await migrateTelegramGroupChat(db, oldId, newId);
    assert.deepEqual(result, { status: "busy", reason: "active_memory_worker" });
    assert.ok(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(oldId).first());
    assert.equal(await db.prepare("SELECT 1 FROM chats WHERE chat_id = ?").bind(newId).first(), null);
    const lease = await db.prepare(
      "SELECT processing_token, (processing_until > NOW()) AS active FROM chat_memory_state WHERE chat_id = ?"
    ).bind(oldId).first();
    assert.deepEqual(lease, { processing_token: token, active: true },
      "the active memory lease must remain attached to the original chat until the worker finishes");
    assert.ok(await getPendingTelegramChatMigration(db, oldId));
  } finally {
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.close();
  }
});


test("Telegram group migration preserves old authorized-chat FK history when both IDs are authorized", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const suffix = BigInt(Date.now()) * 100n;
  const oldId = String(-(suffix + 81n));
  const newId = String(-(suffix + 8_000_000_000_000n + 81n));
  const userId = String(suffix + 87n);
  const learningDate = new Date(Date.UTC(2100, 0, 1) + Number(suffix % 30000n) * 86400000)
    .toISOString().slice(0, 10);
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM daily_learning_runs WHERE learning_date = ?::date").bind(learningDate).run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'group', 'Old authorized group'), (?, 'supergroup', 'Destination authorization')")
      .bind(oldId, newId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'group', 'Old authorized group', ?), (?, 'supergroup', 'Destination authorization', ?)"
    ).bind(oldId, userId, newId, userId).run();
    // Model a destination authorization whose journal state is absent (for example,
    // after a partial legacy repair); otherwise the destination-data guard correctly conflicts.
    await db.prepare("DELETE FROM participant_interaction_journal_state WHERE chat_id = ?").bind(newId).run();
    await db.prepare(
      "UPDATE participant_interaction_journal_state SET started_at = NOW() - INTERVAL '17 days' WHERE chat_id = ?"
    ).bind(oldId).run();
    const oldJournal = await db.prepare(
      "SELECT started_at::text AS started_at FROM participant_interaction_journal_state WHERE chat_id = ?"
    ).bind(oldId).first();
    await db.prepare(
      "INSERT INTO daily_learning_runs (learning_date, deadline_at) VALUES (?::date, NOW() + INTERVAL '1 day')"
    ).bind(learningDate).run();
    await db.prepare(
      "INSERT INTO daily_learning_chat_snapshots (learning_date, chat_id, max_message_id) VALUES (?::date, ?, 88)"
    ).bind(learningDate, oldId).run();

    const result = await migrateTelegramGroupChat(db, oldId, newId);
    assert.equal(result.status, "migrated");
    assert.equal(await db.prepare("SELECT 1 FROM authorized_chats WHERE chat_id = ?").bind(oldId).first(), null);
    assert.ok(await db.prepare("SELECT 1 FROM authorized_chats WHERE chat_id = ?").bind(newId).first(),
      "the pre-existing destination authorization remains the active authorization");
    const journal = await db.prepare(
      "SELECT chat_id::text AS chat_id, started_at::text AS started_at " +
      "FROM participant_interaction_journal_state WHERE chat_id = ?"
    ).bind(newId).first();
    assert.deepEqual(journal, { chat_id: newId, started_at: oldJournal.started_at },
      "the original interaction-observation boundary must survive deletion of the old authorization");
    const snapshot = await db.prepare(
      "SELECT chat_id::text AS chat_id, max_message_id::text AS max_message_id " +
      "FROM daily_learning_chat_snapshots WHERE learning_date = ?::date"
    ).bind(learningDate).first();
    assert.deepEqual(snapshot, { chat_id: newId, max_message_id: "88" },
      "the old authorized group's daily-learning snapshot must survive the authorization merge");
  } finally {
    await db.prepare("DELETE FROM daily_learning_runs WHERE learning_date = ?::date").bind(learningDate).run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_chat_migrations WHERE old_chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(oldId, newId).run().catch(() => {});
    await db.close();
  }
});
