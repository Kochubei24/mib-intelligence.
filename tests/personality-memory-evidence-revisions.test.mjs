import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { storeIncomingMessage } from "../src/message-memory.js";
import { processChatPersonalityMemory } from "../src/personality-memory.js";

const databaseUrl = process.env.DATABASE_URL;

test("source edits and removals create durable profile revisions without resetting an empty profile", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000811;
  const userId = 9000000000811;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const initialProfile = {
    self_reported: [{
      text: "Предпочитает заранее составлять подробный план",
      confidence: "high",
      basis: "self_reported",
      source_message_ids: ["101"],
    }],
    interests: [],
    communication_style: [],
    values: [],
    observed_behaviors: [],
    personality_traits: [],
    third_party_opinions: [],
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Profile evidence revision test', ?)"
    ).bind(chatId, userId).run();

    const firstMessage = {
      chat: { id: chatId, type: "supergroup", title: "Profile evidence revision test" },
      from: { id: userId, username: "profile_evidence_revision_test", first_name: "Profile" },
      message_id: 101,
      date: nowSeconds,
      text: "Раньше я предпочитал заранее составлять подробный план.",
    };
    assert.equal((await storeIncomingMessage(db, firstMessage)).stored, true);

    await db.prepare(
      "INSERT INTO participant_profiles " +
      "(chat_id, user_id, profile, revision, analyzed_through_message_id, created_at, updated_at) " +
      "VALUES (?, ?, ?::jsonb, 1, 101, NOW(), NOW())"
    ).bind(chatId, userId, JSON.stringify(initialProfile)).run();
    await db.prepare(
      "INSERT INTO participant_profile_revisions " +
      "(chat_id, user_id, revision, profile_snapshot, change_source, change_note) " +
      "VALUES (?, ?, 1, ?::jsonb, 'baseline', 'Initial test profile')"
    ).bind(chatId, userId, JSON.stringify(initialProfile)).run();

    const editResult = await storeIncomingMessage(db, {
      ...firstMessage,
      text: "Сейчас я предпочитаю определять цель и выбирать шаги гибко.",
      edit_date: nowSeconds + 1,
    }, true);
    assert.equal(editResult.edited, true);

    let current = await db.prepare(
      "SELECT profile, revision FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, userId).first();
    assert.ok(current, "editing the only supporting message must retain an empty profile shell");
    assert.equal(Number(current.revision), 2);
    assert.deepEqual(current.profile.self_reported, []);

    let revisions = await db.prepare(
      "SELECT revision, change_source, profile_snapshot, change_summary " +
      "FROM participant_profile_revisions WHERE chat_id = ? AND user_id = ? ORDER BY revision"
    ).bind(chatId, userId).all();
    assert.deepEqual(
      revisions.results.map(row => [Number(row.revision), row.change_source]),
      [[1, "baseline"], [2, "source_message_edited"]],
    );
    assert.deepEqual(revisions.results[1].profile_snapshot.self_reported, []);
    assert.ok(revisions.results[1].change_summary.some(change =>
      change.category === "self_reported" && change.removed === 1
    ));

    await storeIncomingMessage(db, {
      ...firstMessage,
      message_id: 102,
      date: nowSeconds + 2,
      text: "Теперь мне подходит гибкий план с одной главной целью.",
    });

    const learned = await processChatPersonalityMemory(
      { DB: db },
      chatId,
      {
        manual: true,
        modelRunner: async (_env, input) => {
          const payload = JSON.parse(input.messages.at(-1).content);
          assert.ok(payload.messages.some(message => message.message_id === "101" &&
            message.text.includes("Сейчас я предпочитаю")));
          assert.ok(payload.messages.some(message => message.message_id === "102"));
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  profiles: [{
                    participant_key: "P1",
                    updates: {
                      self_reported: [{
                        text: "Сейчас предпочитает ставить главную цель и гибко выбирать шаги",
                        confidence: "high",
                        basis: "self_reported",
                        source_message_ids: ["102"],
                      }],
                    },
                    remove: [],
                  }],
                  third_party_opinions: [],
                }),
              },
            }],
          };
        },
      },
    );
    assert.equal(learned.processed, 2);
    current = await db.prepare(
      "SELECT profile, revision FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, userId).first();
    assert.equal(Number(current.revision), 3);
    assert.match(current.profile.self_reported[0].text, /гибко выбирать шаги/u);

    const sourceBeforeRemoval = await db.prepare(
      "SELECT message_id FROM messages WHERE chat_id = ? AND message_id = 102"
    ).bind(chatId).first();
    assert.ok(sourceBeforeRemoval, "the second source message must exist before removal");
    const removedResult = await storeIncomingMessage(db, {
      chat: firstMessage.chat,
      message_id: 102,
      date: nowSeconds + 2,
    }, true);
    assert.deepEqual(removedResult, { stored: false, removed: true }, JSON.stringify(removedResult));

    current = await db.prepare(
      "SELECT profile, revision FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, userId).first();
    assert.ok(current, "removing the final supporting message must not reset the revision sequence");
    assert.equal(Number(current.revision), 4);
    assert.deepEqual(current.profile.self_reported, []);

    revisions = await db.prepare(
      "SELECT revision, change_source, profile_snapshot FROM participant_profile_revisions " +
      "WHERE chat_id = ? AND user_id = ? ORDER BY revision"
    ).bind(chatId, userId).all();
    assert.deepEqual(
      revisions.results.map(row => [Number(row.revision), row.change_source]),
      [
        [1, "baseline"],
        [2, "source_message_edited"],
        [3, "memory_analysis"],
        [4, "source_message_removed"],
      ],
    );
    assert.deepEqual(revisions.results[3].profile_snapshot.self_reported, []);
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close();
  }
});
