import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { storeIncomingMessage } from "../src/message-memory.js";
import { appendProfileRevision } from "../src/profile-revisions.js";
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


test("source reconciliation preserves a Creator profile edit committed while the source message is being edited", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const chatId = -9000000000813;
  const userId = 9000000000813;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const originalProfile = {
    self_reported: [{
      text: "Предпочитает заранее составлять план",
      confidence: "high",
      basis: "self_reported",
      source_message_ids: ["201"],
    }],
    interests: [],
    communication_style: [],
    values: [],
    observed_behaviors: [],
    personality_traits: [],
    third_party_opinions: [],
  };
  const creatorProfile = {
    ...originalProfile,
    self_reported: [{
      text: "Творец уточнил: предпочитает заранее составлять гибкий план",
      confidence: "high",
      basis: "self_reported",
      source_message_ids: ["201"],
      creator_edit: {
        by_user_id: "7000000000000813",
        edited_at: new Date().toISOString(),
        note: "Сохранить уточнение Творца",
      },
    }],
  };

  let unlockCreator;
  let creatorLocked;
  const creatorLockedPromise = new Promise(resolve => { creatorLocked = resolve; });
  const creatorHold = new Promise(resolve => { unlockCreator = resolve; });
  let creatorTransaction;

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Profile source race test', ?)"
    ).bind(chatId, userId).run();

    const source = {
      chat: { id: chatId, type: "supergroup", title: "Profile source race test" },
      from: { id: userId, username: "profile_source_race_test", first_name: "Profile" },
      message_id: 201,
      date: nowSeconds,
      text: "Раньше я предпочитал заранее составлять план.",
    };
    assert.equal((await storeIncomingMessage(db, source)).stored, true);
    await db.prepare(
      "INSERT INTO participant_profiles " +
      "(chat_id, user_id, profile, revision, analyzed_through_message_id, created_at, updated_at) " +
      "VALUES (?, ?, ?::jsonb, 1, 201, NOW(), NOW())"
    ).bind(chatId, userId, JSON.stringify(originalProfile)).run();
    await db.prepare(
      "INSERT INTO participant_profile_revisions " +
      "(chat_id, user_id, revision, profile_snapshot, change_source, change_note) " +
      "VALUES (?, ?, 1, ?::jsonb, 'baseline', 'Initial source-race profile')"
    ).bind(chatId, userId, JSON.stringify(originalProfile)).run();

    creatorTransaction = db.transaction(async tx => {
      const current = await tx.prepare(
        "SELECT profile, revision FROM participant_profiles " +
        "WHERE chat_id = ? AND user_id = ? FOR UPDATE"
      ).bind(chatId, userId).first();
      assert.equal(Number(current.revision), 1);
      await tx.prepare(
        "UPDATE participant_profiles SET profile = ?::jsonb, revision = 2, updated_at = NOW() " +
        "WHERE chat_id = ? AND user_id = ? AND revision = 1"
      ).bind(JSON.stringify(creatorProfile), chatId, userId).run();
      await appendProfileRevision(tx, {
        chatId,
        userId,
        revision: 2,
        profile: creatorProfile,
        source: "creator_edit",
        actorTelegramId: "7000000000000813",
        note: "Сохранить уточнение Творца",
        summary: [{
          category: "self_reported",
          action: "edited",
          before: originalProfile.self_reported[0].text,
          after: creatorProfile.self_reported[0].text,
        }],
      });
      creatorLocked();
      await creatorHold;
    });

    await creatorLockedPromise;
    let sourceEditCompleted = false;
    const sourceEdit = storeIncomingMessage(db, {
      ...source,
      text: "Сейчас я предпочитаю выбирать шаги гибко.",
      edit_date: nowSeconds + 1,
    }, true).then(result => {
      sourceEditCompleted = true;
      return result;
    });

    let waitingForProfileLock = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const waiting = await db.prepare(
        "SELECT COUNT(*)::integer AS count FROM pg_stat_activity " +
        "WHERE wait_event_type = 'Lock' " +
        "AND query ILIKE '%FROM participant_profiles%' " +
        "AND query ILIKE '%FOR UPDATE%'"
      ).first();
      if (Number(waiting?.count || 0) > 0) {
        waitingForProfileLock = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(waitingForProfileLock, true,
      "the source reconciliation must wait for the in-flight Creator row edit");
    assert.equal(sourceEditCompleted, false);

    unlockCreator();
    await creatorTransaction;
    const editResult = await sourceEdit;
    assert.equal(editResult.edited, true);

    const current = await db.prepare(
      "SELECT profile, revision FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, userId).first();
    assert.equal(Number(current.revision), 3);
    assert.deepEqual(current.profile.self_reported, [],
      "the edited source should invalidate the Creator-corrected fact only after preserving its revision");

    const revisions = await db.prepare(
      "SELECT revision, change_source, profile_snapshot FROM participant_profile_revisions " +
      "WHERE chat_id = ? AND user_id = ? ORDER BY revision"
    ).bind(chatId, userId).all();
    assert.deepEqual(
      revisions.results.map(row => [Number(row.revision), row.change_source]),
      [[1, "baseline"], [2, "creator_edit"], [3, "source_message_edited"]],
    );
    assert.equal(
      revisions.results[1].profile_snapshot.self_reported[0].text,
      creatorProfile.self_reported[0].text,
      "the Creator's corrected wording must remain in its own durable revision",
    );
    assert.ok(revisions.results[1].profile_snapshot.self_reported[0].creator_edit);
    assert.deepEqual(revisions.results[2].profile_snapshot.self_reported, []);
  } finally {
    unlockCreator?.();
    await creatorTransaction?.catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close();
  }
});
