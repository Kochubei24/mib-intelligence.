import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { processChatPersonalityMemory } from "../src/personality-memory.js";

test("stale Gemini profile analysis cannot overwrite a Creator edit made while the model is running", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: process.env.DATABASE_URL, DB_POOL_MAX: "2" });
  const chatId = "-9000000000941";
  const userId = "9000000000941";
  const messageId = "9000000000941001";
  const initialProfile = {
    self_reported: [],
    interests: [{
      text: "Любит шахматы",
      confidence: "medium",
      basis: "observed_behavior",
      source_message_ids: [messageId],
    }],
    communication_style: [],
    values: [],
    observed_behaviors: [],
    personality_traits: [],
    third_party_opinions: [],
  };
  const creatorProfile = {
    ...initialProfile,
    interests: [{
      text: "Увлекается шахматами и стратегическими играми",
      confidence: "medium",
      basis: "observed_behavior",
      source_message_ids: [messageId],
      creator_edit: {
        by_user_id: "7000000000000941",
        edited_at: "2026-12-20T20:00:00.000Z",
        note: "Уточнена формулировка Творцом",
      },
    }],
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare("DELETE FROM blocked_users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Profile revision race test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Profile revision race test', '7000000000000941')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'profile_race', 'Profile')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, ?, ?, 'user', NOW() - INTERVAL '15 minutes', 'Я часто играю в шахматы.', 'text')"
    ).bind(chatId, messageId, userId).run();
    await db.prepare(
      "INSERT INTO participant_profiles (chat_id, user_id, profile, revision, analyzed_through_message_id) " +
      "VALUES (?, ?, ?::jsonb, 1, ?)"
    ).bind(chatId, userId, JSON.stringify(initialProfile), messageId).run();
    await db.prepare(
      "INSERT INTO participant_profile_revisions " +
      "(chat_id, user_id, revision, profile_snapshot, change_source, change_note) " +
      "VALUES (?, ?, 1, ?::jsonb, 'baseline', 'Исходная редакция')"
    ).bind(chatId, userId, JSON.stringify(initialProfile)).run();
    // This isolated integration fixture owns the database-wide worker slot.
    // Clear any lease left by an earlier serial test before exercising the race.
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1").run();

    const result = await processChatPersonalityMemory({
      DB: db,
      GEMINI_API_KEY: "test-gemini-key",
    }, chatId, {
      modelRunner: async (_env, input) => {
        const payload = JSON.parse(input.messages.at(-1).content);
        const participantKey = payload.participants[0].participant_key;
        const sourceId = String(payload.messages[0].message_id);

        // Simulate a Creator edit committing after the worker read revision 1
        // but before Gemini returns its proposed update.
        await db.prepare(
          "UPDATE participant_profiles SET profile = ?::jsonb, revision = 2, updated_at = NOW() " +
          "WHERE chat_id = ? AND user_id = ? AND revision = 1"
        ).bind(JSON.stringify(creatorProfile), chatId, userId).run();
        await db.prepare(
          "INSERT INTO participant_profile_revisions " +
          "(chat_id, user_id, revision, profile_snapshot, change_source, changed_by, change_note, change_summary) " +
          "VALUES (?, ?, 2, ?::jsonb, 'creator_edit', '7000000000000941', " +
          "'Уточнена формулировка Творцом', ?::jsonb)"
        ).bind(chatId, userId, JSON.stringify(creatorProfile), JSON.stringify([{
          category: "interests",
          action: "edited",
          before: "Любит шахматы",
          after: "Увлекается шахматами и стратегическими играми",
        }])).run();

        return JSON.stringify({
          profiles: [{
            participant_key: participantKey,
            updates: {
              self_reported: [],
              interests: [{
                text: "Любит шахматы и настольные стратегии",
                confidence: "high",
                basis: "observed_behavior",
                source_message_ids: [sourceId],
              }],
              communication_style: [],
              values: [],
              observed_behaviors: [],
              personality_traits: [],
            },
            remove: [],
          }],
          third_party_opinions: [],
        });
      },
    });

    assert.equal(result.retry, true);
    assert.equal(result.processed, 0);

    const current = await db.prepare(
      "SELECT profile, revision FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, userId).first();
    assert.equal(Number(current.revision), 2);
    assert.equal(current.profile.interests[0].text, creatorProfile.interests[0].text);
    assert.ok(current.profile.interests[0].creator_edit);

    const revisions = await db.prepare(
      "SELECT revision, change_source FROM participant_profile_revisions " +
      "WHERE chat_id = ? AND user_id = ? ORDER BY revision"
    ).bind(chatId, userId).all();
    assert.deepEqual(revisions.results.map(row => [row.revision, row.change_source]), [
      [1, "baseline"],
      [2, "creator_edit"],
    ]);
  } finally {
    await db.prepare("DELETE FROM participant_profile_revisions WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM participant_profiles WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chat_personality_memory_state WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chat_memory_state WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close();
  }
});
