import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { storeBotMessage, storeIncomingMessage } from "../src/message-memory.js";
import {
  applyFactUpdates,
  getParticipantProfileContext,
  processChatPersonalityMemory,
} from "../src/personality-memory.js";

test("MIB memory cannot automatically remove a Creator-corrected profile fact", () => {
  const creatorCorrected = {
    text: "Увлекается шахматами и стратегическими играми",
    confidence: "medium",
    basis: "observed_behavior",
    source_message_ids: ["9001"],
    creator_edit: {
      by_user_id: "7000000000001",
      edited_at: "2026-12-20T20:00:00.000Z",
      note: "Уточнена формулировка",
    },
  };
  const ordinaryFact = {
    text: "Играет в шашки",
    confidence: "low",
    basis: "observed_behavior",
    source_message_ids: ["9002"],
  };

  const merged = applyFactUpdates(
    [creatorCorrected, ordinaryFact],
    [],
    [
      { category: "interests", text: creatorCorrected.text, source_message_ids: ["9001"] },
      { category: "interests", text: ordinaryFact.text, source_message_ids: ["9002"] },
    ],
    "interests",
    new Set(["9001", "9002"]),
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].text, creatorCorrected.text);
  assert.deepEqual(merged[0].creator_edit, creatorCorrected.creator_edit);
});

const databaseUrl = process.env.DATABASE_URL;

test("personality memory builds durable profiles from group chat and separates third-party opinions", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const chatId = -9000000000711;
  const temporalChatId = -9000000000713;
  const aliceId = 9000000000711;
  const bobId = 9000000000712;
  const nowSeconds = Math.floor(Date.now() / 1000);
  let modelCalls = 0;

  const fakeModel = async (_env, input, options) => {
    modelCalls++;
    assert.equal(options.provider, undefined);
    assert.equal(options.stage, "personality_memory");
    const payload = JSON.parse(input.messages.at(-1).content);
    assert.equal(payload.messages.length, 12);
    assert.ok(payload.messages.some(item => item.author === "P1"));
    assert.ok(payload.messages.some(item => item.author === "P2"));
    assert.ok(payload.messages.every(item => !("telegram_id" in item)));

    const alice = payload.participants.find(item => item.participant_key === "P1");
    const bob = payload.participants.find(item => item.participant_key === "P2");
    assert.ok(alice && bob);

    return {
      choices: [{
        message: {
          content: JSON.stringify({
            profiles: [{
              participant_key: alice.participant_key,
              updates: {
                self_reported: [{
                  text: "Интересуется стратегическими играми",
                  confidence: "high",
                  basis: "self_reported",
                  source_message_ids: ["1", "3", "5"],
                }, {
                  text: "Раньше предпочитала заранее подробно планировать командные задачи",
                  confidence: "high",
                  basis: "self_reported",
                  source_message_ids: ["1", "3", "5"],
                }, {
                  // Message 2 belongs to Bob; it must not become Alice's fact.
                  text: "Сам описывает себя как нетерпеливого",
                  confidence: "high",
                  basis: "self_reported",
                  source_message_ids: ["2"],
                }],
                interests: [
                  {
                    text: "Регулярно обсуждает игровые стратегии",
                    confidence: "high",
                    basis: "repeated_pattern",
                    source_message_ids: ["1", "3", "5"],
                  },
                  {
                    text: "регулярно  обсуждает игровые стратегии!",
                    confidence: "medium",
                    basis: "repeated_pattern",
                    source_message_ids: ["7", "9"],
                  },
                ],
                communication_style: [{
                  text: "Предпочитает обстоятельные обсуждения",
                  confidence: "high",
                  basis: "repeated_pattern",
                  source_message_ids: ["1", "5"],
                }],
                observed_behaviors: [{
                  text: "Системно организует обсуждения",
                  confidence: "medium",
                  basis: "observed_behavior",
                  source_message_ids: ["1", "5"],
                }, {
                  text: "Системно организует обсуждения",
                  confidence: "high",
                  basis: "repeated_pattern",
                  source_message_ids: ["3", "7", "9"],
                }],
                personality_traits: [{
                  text: "Последовательно организует совместную работу",
                  confidence: "high",
                  basis: "repeated_pattern",
                  source_message_ids: ["1", "5", "9"],
                }],
              },
              remove: [],
            }, {
              participant_key: bob.participant_key,
              updates: {
                self_reported: [{
                  text: "Сам описывает себя как нетерпеливого",
                  confidence: "medium",
                  basis: "self_reported",
                  source_message_ids: ["2"],
                }],
                observed_behaviors: [{
                  text: "Кратковременная особенность поведения",
                  confidence: "high",
                  basis: "observed_behavior",
                  source_message_ids: ["2"],
                }, {
                  text: "Сам считает себя нетерпеливым",
                  confidence: "high",
                  basis: "self_reported",
                  source_message_ids: ["2"],
                }],
                personality_traits: [
                  {
                    text: "Склонен к вспыльчивости",
                    confidence: "high",
                    basis: "observed_behavior",
                    source_message_ids: ["2"],
                  },
                  {
                    text: "Всегда действует импульсивно",
                    confidence: "high",
                    basis: "observed_behavior",
                    source_message_ids: ["2", "4", "6"],
                  },
                  {
                    text: "Сохраняет терпение в обсуждениях",
                    confidence: "high",
                    basis: "repeated_pattern",
                    source_message_ids: ["2", "4"],
                  },
                  {
                    text: "Сам описывает себя как нетерпеливого",
                    confidence: "medium",
                    basis: "self_reported",
                    source_message_ids: ["2"],
                  },
                ],
              },
              remove: [],
            }],
            third_party_opinions: [{
              about_participant_key: bob.participant_key,
              by_participant_key: alice.participant_key,
              text: "Считает его надёжным партнёром по игре",
              source_message_ids: ["11"],
            }, {
              // This opinion claims Alice as its author but cites Bob's message.
              // It must be rejected instead of being attributed to Alice.
              about_participant_key: bob.participant_key,
              by_participant_key: alice.participant_key,
              text: "Считает его безответственным участником",
              source_message_ids: ["2"],
            }],
          }),
        },
      }],
    };
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id IN (?, ?)").bind(chatId, temporalChatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'supergroup', ?, ?), (?, 'supergroup', ?, ?)"
    ).bind(chatId, "Personality memory test", aliceId, temporalChatId, "Temporal profile reconciliation test", aliceId).run();
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run();

    for (let id = 1; id <= 12; id++) {
      const fromAlice = id % 2 === 1;
      await storeIncomingMessage(db, {
        chat: { id: chatId, type: "supergroup", title: "Personality memory test" },
        from: fromAlice
          ? { id: aliceId, username: "profile_alice", first_name: "Alice" }
          : { id: bobId, username: "profile_bob", first_name: "Bob" },
        message_id: id,
        date: nowSeconds - 60 + id,
        text: "Обычное сообщение участника номер " + id,
      });
    }

    const before = await db.prepare(
      "SELECT needs_processing, last_processed_message_id FROM chat_personality_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(before, null,
      "incoming messages must not create an automatic personality-memory queue");


    const withoutRunner = await processChatPersonalityMemory(
      { DB: db },
      chatId,
      { manual: true },
    );
    assert.equal(withoutRunner.skipped, "manual_runner_required");

    const result = await processChatPersonalityMemory(
      { DB: db },
      chatId,
      { modelRunner: fakeModel, manual: true },
    );
    assert.equal(result.processed, 12);
    assert.equal(result.profilesUpdated, 2);
    assert.equal(modelCalls, 1);

    const alice = await db.prepare(
      "SELECT profile::text AS profile, revision FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, aliceId).first();
    const bob = await db.prepare(
      "SELECT profile::text AS profile, revision FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, bobId).first();
    const initialRevisionRows = await db.prepare(
      "SELECT revision, change_source, profile_snapshot FROM participant_profile_revisions " +
      "WHERE chat_id = ? AND user_id = ? ORDER BY revision ASC"
    ).bind(chatId, aliceId).all();
    assert.equal(alice.revision, 1);
    assert.equal(initialRevisionRows.results.length, 1);
    assert.equal(initialRevisionRows.results[0].revision, 1);
    assert.equal(initialRevisionRows.results[0].change_source, "memory_analysis");
    assert.equal(initialRevisionRows.results[0].profile_snapshot.interests.length, 1);
    assert.equal(bob.revision, 1);
    assert.match(alice.profile, /стратегическими играми/);
    assert.match(bob.profile, /надёжным партнёром/);
    const bobProfile = JSON.parse(bob.profile);
    assert.equal(bobProfile.third_party_opinions.length, 1,
      "an opinion must be discarded when its cited message belongs to a different author");
    assert.equal(bobProfile.third_party_opinions[0].text, "Считает его надёжным партнёром по игре");
    assert.equal(bobProfile.third_party_opinions[0].by_user_id, String(aliceId));
    assert.equal(bobProfile.observed_behaviors.length, 1,
      "a self-description mislabeled as observed behavior must be rejected");
    assert.equal(bobProfile.observed_behaviors[0].confidence, "low");
    assert.equal(bobProfile.observed_behaviors[0].basis, "observed_behavior");
    assert.deepEqual(bobProfile.personality_traits, [],
      "self-reported or weakly supported items must not be stored as inferred personality traits");
    assert.deepEqual(bobProfile.self_reported.map(item => item.text),
      ["Сам описывает себя как нетерпеливого"],
      "direct self-descriptions belong in the self_reported category");
    const aliceProfile = JSON.parse(alice.profile);
    assert.doesNotMatch(alice.profile, /Сам описывает себя как нетерпеливого/u,
      "an author's profile must not accept another participant's source message");
    assert.equal(aliceProfile.personality_traits[0].source_message_ids.length, 3);
    assert.equal(aliceProfile.observed_behaviors.length, 2,
      "same wording with different evidence bases must remain separate facts");
    assert.deepEqual(
      aliceProfile.observed_behaviors.map(item => item.basis).sort(),
      ["observed_behavior", "repeated_pattern"],
    );
    const aliceInterests = aliceProfile.interests;
    assert.equal(aliceInterests.length, 1, "case/spacing/punctuation variants must not create duplicate facts");
    assert.equal(aliceInterests[0].source_message_ids.length, 5, "duplicate evidence must be merged");
    assert.doesNotMatch(alice.profile, /Обычное сообщение участника/);

    const personalizedContext = await getParticipantProfileContext(db, chatId, aliceId);
    assert.match(personalizedContext, /обстоятельные обсуждения/);
    assert.doesNotMatch(personalizedContext, /надёжным партнёром/);

    const completed = await db.prepare(
      "SELECT needs_processing, last_processed_message_id FROM chat_personality_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(completed.needs_processing, false);
    assert.equal(Number(completed.last_processed_message_id), 12);

    await storeIncomingMessage(db, {
      chat: { id: chatId, type: "supergroup", title: "Personality memory test" },
      from: { id: aliceId, username: "profile_alice", first_name: "Alice" },
      message_id: 13,
      date: nowSeconds,
      text: "Сейчас мне удобнее определить главную цель, а шаги выбирать по обстоятельствам, а не составлять подробный план.",
    });
    await db.prepare(
      "UPDATE chat_personality_memory_state SET needs_processing = TRUE, " +
      "next_attempt_at = NOW() + INTERVAL '1 minute' WHERE chat_id = ?"
    ).bind(chatId).run();
    const throttled = await processChatPersonalityMemory(
      { DB: db },
      chatId,
      { modelRunner: fakeModel },
    );
    assert.equal(throttled.skipped, "throttled");
    assert.equal(modelCalls, 1);

    await db.prepare(
      "UPDATE chat_personality_memory_state SET next_attempt_at = NOW() - INTERVAL '1 minute', " +
      "needs_processing = TRUE WHERE chat_id = ?"
    ).bind(chatId).run();
    const deferred = await processChatPersonalityMemory(
      { DB: db },
      chatId,
      { modelRunner: fakeModel },
    );
    assert.equal(deferred.deferred, true);
    assert.equal(modelCalls, 1);

    await db.prepare(
      "UPDATE messages SET message_date = NOW() - INTERVAL '30 minutes' WHERE chat_id = ? AND message_id = 13"
    ).bind(chatId).run();
    await storeIncomingMessage(db, {
      chat: { id: chatId, type: "supergroup", title: "Personality memory test" },
      from: { id: aliceId, username: "profile_alice", first_name: "Alice" },
      message_id: 1,
      date: nowSeconds - 1799,
      edit_date: nowSeconds + 20,
      text: "Исправленная реплика участника.",
    }, true);
    await db.prepare(
      "UPDATE chat_personality_memory_state SET next_attempt_at = NOW() - INTERVAL '1 minute', " +
      "needs_processing = TRUE WHERE chat_id = ?"
    ).bind(chatId).run();
    const editState = await db.prepare(
      "SELECT needs_processing, last_processed_message_id FROM chat_personality_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(editState.needs_processing, true);
    assert.equal(Number(editState.last_processed_message_id), 0);

    const aliceAfterEvidenceInvalidation = await db.prepare(
      "SELECT profile FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, aliceId).first();
    assert.deepEqual(aliceAfterEvidenceInvalidation.profile.personality_traits, [],
      "an edited source must remove a non-self-reported stable trait once fewer than three sources remain");
    assert.equal(aliceAfterEvidenceInvalidation.profile.communication_style[0].confidence, "low",
      "confidence must be reduced when editing leaves only one supporting message");

    const corrected = await processChatPersonalityMemory(
      { DB: db },
      chatId,
      {
        manual: true,
        modelRunner: async (_env, input) => {
          const payload = JSON.parse(input.messages.at(-1).content);
          const aliceProfile = payload.current_profiles.find(item => item.participant_key === "P1");
          assert.ok(aliceProfile);
          assert.equal(Object.hasOwn(aliceProfile.profile, "third_party_opinions"), false);
          const priorInterest = aliceProfile.profile.interests.find(item =>
            item.text === "Регулярно обсуждает игровые стратегии"
          );
          assert.ok(priorInterest);
          assert.equal(priorInterest.source_message_ids.includes("1"), false);
          const priorSelfDescription = aliceProfile.profile.self_reported.find(item =>
            item.text === "Раньше предпочитала заранее подробно планировать командные задачи"
          );
          assert.ok(priorSelfDescription,
            "the previous self-description should remain available for an explicit temporal update");
          assert.equal(priorSelfDescription.source_message_ids.includes("1"), false);
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  profiles: [{
                    participant_key: "P1",
                    updates: {
                      self_reported: [{
                        text: "Сейчас предпочитает гибко выбирать шаги по обстоятельствам",
                        confidence: "high",
                        basis: "self_reported",
                        source_message_ids: ["13"],
                      }],
                      interests: [{
                        text: "Прежний интерес к игровым стратегиям больше не подтверждается",
                        confidence: "medium",
                        basis: "self_reported",
                        source_message_ids: ["13"],
                      }],
                    },
                    remove: [{
                      category: "self_reported",
                      text: "Раньше предпочитала заранее подробно планировать командные задачи",
                      source_message_ids: ["13"],
                    }, {
                      category: "interests",
                      text: "Регулярно обсуждает игровые стратегии",
                      source_message_ids: ["13"],
                    }],
                  }],
                  third_party_opinions: [],
                }),
              },
            }],
          };
        },
      },
    );
    assert.equal(corrected.processed, 13);
    const aliceAfterCorrection = await db.prepare(
      "SELECT profile::text AS profile FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, aliceId).first();
    assert.doesNotMatch(aliceAfterCorrection.profile, /Регулярно обсуждает игровые стратегии/);
    assert.match(aliceAfterCorrection.profile, /больше не подтверждается/);
    assert.doesNotMatch(aliceAfterCorrection.profile, /Раньше предпочитала заранее подробно планировать командные задачи/);
    assert.match(aliceAfterCorrection.profile, /Сейчас предпочитает гибко выбирать шаги по обстоятельствам/);

    // A clear current self-report must supersede stale profile facts even if
    // Gemini omits the corresponding remove entries from its JSON response.
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(temporalChatId).run();
    for (let id = 1; id <= 3; id++) {
      await storeIncomingMessage(db, {
        chat: { id: temporalChatId, type: "supergroup", title: "Temporal profile reconciliation test" },
        from: { id: aliceId, username: "profile_alice", first_name: "Alice" },
        message_id: id,
        date: nowSeconds - 3600 + id,
        text: "Раньше я предпочитал заранее подробно планировать задачи и составлять чек-листы.",
      });
    }
    await db.prepare(
      "INSERT INTO participant_profiles " +
      "(chat_id, user_id, profile, analyzed_through_message_id, created_at, updated_at) " +
      "VALUES (?, ?, ?::jsonb, 3, NOW(), NOW())"
    ).bind(temporalChatId, aliceId, JSON.stringify({
      self_reported: [{
        text: "Предпочитает заранее подробно планировать задачи и составлять чек-листы",
        confidence: "high",
        basis: "self_reported",
        source_message_ids: ["1", "2", "3"],
      }],
      interests: [],
      communication_style: [],
      values: [],
      observed_behaviors: [],
      personality_traits: [{
        text: "Заранее планирует задачи и предпочитает подробные чек-листы",
        confidence: "high",
        basis: "repeated_pattern",
        source_message_ids: ["1", "2", "3"],
      }],
      third_party_opinions: [],
    })).run();
    await db.prepare(
      "INSERT INTO chat_personality_memory_state " +
      "(chat_id, last_processed_message_id, needs_processing, next_attempt_at) " +
      "VALUES (?, 3, TRUE, NOW() - INTERVAL '1 minute') " +
      "ON CONFLICT(chat_id) DO UPDATE SET last_processed_message_id = 3, " +
      "needs_processing = TRUE, next_attempt_at = NOW() - INTERVAL '1 minute'"
    ).bind(temporalChatId).run();

    await storeIncomingMessage(db, {
      chat: { id: temporalChatId, type: "supergroup", title: "Temporal profile reconciliation test" },
      from: { id: aliceId, username: "profile_alice", first_name: "Alice" },
      message_id: 4,
      date: nowSeconds - 1800,
      text: "Раньше я составлял подробные планы, но этот подход перестал отражать мой нынешний способ работы.",
    });
    await storeIncomingMessage(db, {
      chat: { id: temporalChatId, type: "supergroup", title: "Temporal profile reconciliation test" },
      from: { id: aliceId, username: "profile_alice", first_name: "Alice" },
      message_id: 5,
      date: nowSeconds - 1799,
      text: "Я больше не составляю подробные чек-листы: сейчас фиксирую главную цель и гибко выбираю шаги по обстоятельствам.",
    });

    const temporalResult = await processChatPersonalityMemory(
      { DB: db },
      temporalChatId,
      {
        manual: true,
        modelRunner: async (_env, input) => {
          const payload = JSON.parse(input.messages.at(-1).content);
          assert.match(payload.messages.map(message => message.text).join("\n"), /больше не составляю/);
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  profiles: [{
                    participant_key: "P1",
                    updates: {
                      self_reported: [{
                        text: "Сейчас предпочитает фиксировать главную цель и гибко выбирать шаги по обстоятельствам вместо подробных планов",
                        confidence: "high",
                        basis: "self_reported",
                        source_message_ids: ["5"],
                      }],
                      personality_traits: [{
                        text: "Заранее планирует задачи и предпочитает подробные чек-листы",
                        confidence: "high",
                        basis: "repeated_pattern",
                        source_message_ids: ["4", "5"],
                      }],
                    },
                    // Repeat the stale trait and provide an invalid removal
                    // using only old evidence IDs. The fallback must create a
                    // valid removal from the current explicit self-report.
                    remove: [
                      {
                        category: "self_reported",
                        text: "Предпочитает заранее подробно планировать задачи и составлять чек-листы",
                        source_message_ids: ["1", "2", "3"],
                      },
                      {
                        category: "personality_traits",
                        text: "Заранее планирует задачи и предпочитает подробные чек-листы",
                        source_message_ids: ["1", "2", "3"],
                      },
                    ],
                  }],
                  third_party_opinions: [],
                }),
              },
            }],
          };
        },
      },
    );
    assert.equal(temporalResult.processed, 2);
    const temporalStored = await db.prepare(
      "SELECT profile FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(temporalChatId, aliceId).first();
    assert.ok(temporalStored);
    assert.ok(
      !temporalStored.profile.self_reported.some(item => item.text ===
        "Предпочитает заранее подробно планировать задачи и составлять чек-листы"),
      "explicit temporal self-report must remove the obsolete self-reported preference",
    );
    assert.deepEqual(
      temporalStored.profile.personality_traits,
      [],
      "explicit temporal self-report must remove the matching obsolete inferred trait",
    );
    assert.match(
      temporalStored.profile.self_reported.map(item => item.text).join("\n"),
      /гибко выбирать шаги/,
      "the new current self-report must be retained",
    );

    // A one-topic self-report still needs to supersede a stale preference:
    // "prefers coffee" -> "no longer drinks coffee" shares only one topic term.
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(temporalChatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(temporalChatId).run();
    for (let id = 1; id <= 3; id++) {
      await storeIncomingMessage(db, {
        chat: { id: temporalChatId, type: "supergroup", title: "Single-topic temporal reconciliation test" },
        from: { id: aliceId, username: "profile_alice", first_name: "Alice" },
        message_id: id,
        date: nowSeconds - 120 + id,
        text: "Раньше я предпочитал кофе.",
      });
    }
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Single-topic temporal reconciliation test', ?)"
    ).bind(temporalChatId, aliceId).run();
    const coffeeProfile = {
      self_reported: [{
        text: "Предпочитает кофе",
        confidence: "high",
        basis: "self_reported",
        source_message_ids: ["1", "2", "3"],
      }],
      interests: [],
      communication_style: [],
      values: [],
      observed_behaviors: [],
      personality_traits: [],
      third_party_opinions: [],
    };
    await db.prepare(
      "INSERT INTO participant_profiles " +
      "(chat_id, user_id, profile, analyzed_through_message_id, created_at, updated_at) " +
      "VALUES (?, ?, ?::jsonb, 3, NOW(), NOW())"
    ).bind(temporalChatId, aliceId, JSON.stringify(coffeeProfile)).run();
    await db.prepare(
      "INSERT INTO participant_profile_revisions " +
      "(chat_id, user_id, revision, profile_snapshot, change_source, change_note) " +
      "VALUES (?, ?, 1, ?::jsonb, 'baseline', 'Single-topic temporal baseline')"
    ).bind(temporalChatId, aliceId, JSON.stringify(coffeeProfile)).run();
    await db.prepare(
      "INSERT INTO chat_personality_memory_state " +
      "(chat_id, last_processed_message_id, needs_processing, next_attempt_at) " +
      "VALUES (?, 3, TRUE, NOW() - INTERVAL '1 minute') " +
      "ON CONFLICT(chat_id) DO UPDATE SET last_processed_message_id = 3, " +
      "needs_processing = TRUE, next_attempt_at = NOW() - INTERVAL '1 minute'"
    ).bind(temporalChatId).run();
    await storeIncomingMessage(db, {
      chat: { id: temporalChatId, type: "supergroup", title: "Single-topic temporal reconciliation test" },
      from: { id: aliceId, username: "profile_alice", first_name: "Alice" },
      message_id: 4,
      date: nowSeconds - 60,
      text: "Раньше я предпочитал кофе, но теперь больше не пью кофе.",
    });
    const singleTopicResult = await processChatPersonalityMemory(
      { DB: db },
      temporalChatId,
      {
        manual: true,
        modelRunner: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                profiles: [{
                  participant_key: "P1",
                  updates: {
                    self_reported: [{
                      text: "Больше не пьёт кофе",
                      confidence: "high",
                      basis: "self_reported",
                      source_message_ids: ["4"],
                    }],
                  },
                  // The deterministic fallback must reconcile the stale fact.
                  remove: [],
                }],
                third_party_opinions: [],
              }),
            },
          }],
        }),
      },
    );
    assert.equal(singleTopicResult.processed, 1);
    const coffeeAfterUpdate = await db.prepare(
      "SELECT profile FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(temporalChatId, aliceId).first();
    assert.ok(coffeeAfterUpdate);
    assert.deepEqual(
      coffeeAfterUpdate.profile.self_reported.map(item => item.text),
      ["Больше не пьёт кофе"],
      "a single shared topic term must reconcile a short, explicit temporal self-report",
    );

    const deletedEdit = await storeIncomingMessage(db, {
      chat: { id: chatId, type: "supergroup", title: "Personality memory test" },
      from: { id: bobId, username: "profile_bob", first_name: "Bob" },
      message_id: 2,
      date: nowSeconds + 2,
    }, true);
    assert.equal(deletedEdit.removed, true);
    const bobAfterRemoval = await db.prepare(
      "SELECT profile::text AS profile FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, bobId).first();
    assert.doesNotMatch(bobAfterRemoval.profile, /Кратковременная особенность поведения/);
    assert.match(bobAfterRemoval.profile, /надёжным партнёром/);

    await db.prepare("DELETE FROM messages WHERE chat_id = ?").bind(chatId).run();
    const persistent = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_profiles WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(Number(persistent.count), 2);

    // Blocking a member erases their profile revisions and removes their
    // opinions from every retained snapshot and change summary of other members.
    await db.prepare(
      "INSERT INTO blocked_users (user_id, blocked_by) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING"
    ).bind(aliceId, bobId).run();
    await db.prepare("DELETE FROM participant_profiles WHERE user_id = ?").bind(aliceId).run();
    await db.prepare("DELETE FROM participant_profile_revisions WHERE user_id = ?").bind(aliceId).run();
    await db.prepare(
      "UPDATE participant_profile_revisions AS history SET " +
      "profile_snapshot = jsonb_set(history.profile_snapshot, '{third_party_opinions}', COALESCE((" +
      "SELECT jsonb_agg(opinion.value) FROM jsonb_array_elements(" +
      "COALESCE(history.profile_snapshot->'third_party_opinions', '[]'::jsonb)) AS opinion(value) " +
      "WHERE opinion.value->>'by_user_id' <> ?::text), '[]'::jsonb)), " +
      "change_summary = COALESCE((" +
      "SELECT jsonb_agg(change.value) FROM jsonb_array_elements(" +
      "COALESCE(history.change_summary, '[]'::jsonb)) AS change(value) " +
      "WHERE NOT (change.value->>'category' = 'third_party_opinions' " +
      "AND change.value->>'by_user_id' = ?::text)), '[]'::jsonb) " +
      "WHERE history.user_id <> ? AND (" +
      "EXISTS (SELECT 1 FROM jsonb_array_elements(" +
      "COALESCE(history.profile_snapshot->'third_party_opinions', '[]'::jsonb)) AS opinion(value) " +
      "WHERE opinion.value->>'by_user_id' = ?::text) OR " +
      "EXISTS (SELECT 1 FROM jsonb_array_elements(" +
      "COALESCE(history.change_summary, '[]'::jsonb)) AS change(value) " +
      "WHERE change.value->>'category' = 'third_party_opinions' " +
      "AND change.value->>'by_user_id' = ?::text))"
    ).bind(aliceId, aliceId, aliceId, aliceId, aliceId).run();
    await db.prepare(
      "WITH updated_profiles AS (" +
      "UPDATE participant_profiles AS owner SET profile = jsonb_set(" +
      "owner.profile, '{third_party_opinions}', COALESCE((" +
      "SELECT jsonb_agg(opinion.value) FROM jsonb_array_elements(" +
      "COALESCE(owner.profile->'third_party_opinions', '[]'::jsonb)) AS opinion(value) " +
      "WHERE opinion.value->>'by_user_id' <> ?::text), '[]'::jsonb)), " +
      "revision = revision + 1, updated_at = NOW() " +
      "WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(" +
      "COALESCE(owner.profile->'third_party_opinions', '[]'::jsonb)) AS opinion(value) " +
      "WHERE opinion.value->>'by_user_id' = ?::text) " +
      "RETURNING chat_id, user_id, revision, profile) " +
      "INSERT INTO participant_profile_revisions " +
      "(chat_id, user_id, revision, profile_snapshot, change_source, change_note, change_summary) " +
      "SELECT chat_id, user_id, revision, profile, 'blocked_cleanup', " +
      "'Удалены мнения заблокированного участника', '[]'::jsonb FROM updated_profiles"
    ).bind(aliceId, aliceId).run();

    const blockedProfile = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, aliceId).first();
    assert.equal(Number(blockedProfile.count), 0);
    const blockedHistory = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_profile_revisions WHERE user_id = ?"
    ).bind(aliceId).first();
    assert.equal(Number(blockedHistory.count), 0);
    const bobAfterBlock = await db.prepare(
      "SELECT profile, revision FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, bobId).first();
    assert.deepEqual(bobAfterBlock.profile.third_party_opinions, []);
    const bobHistory = await db.prepare(
      "SELECT profile_snapshot, change_summary, change_source FROM participant_profile_revisions " +
      "WHERE chat_id = ? AND user_id = ? ORDER BY revision DESC"
    ).bind(chatId, bobId).all();
    assert.ok(bobHistory.results.length > 0);
    assert.equal(bobHistory.results[0].change_source, "blocked_cleanup");
    for (const revision of bobHistory.results) {
      assert.equal(
        (revision.profile_snapshot.third_party_opinions || []).some(opinion => String(opinion.by_user_id) === String(aliceId)),
        false,
      );
      assert.equal(
        (revision.change_summary || []).some(change =>
          change.category === "third_party_opinions" && String(change.by_user_id) === String(aliceId)),
        false,
      );
    }
    assert.equal(await getParticipantProfileContext(db, chatId, aliceId), "");
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id IN (?, ?)").bind(chatId, temporalChatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(temporalChatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run().catch(() => {});
    await db.close();
  }
});


test("MIB replies provide group context but can never support a participant profile fact", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000817;
  const userId = 9000000000817;
  const nowSeconds = Math.floor(Date.now() / 1000);

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();

    const chat = { id: chatId, type: "supergroup", title: "MIB source attribution test" };
    const userMessage = {
      chat,
      from: { id: userId, username: "profile_source_owner", first_name: "Participant" },
      message_id: 1,
      date: nowSeconds,
      text: "Я предпочитаю спокойные игры и неторопливые обсуждения.",
    };
    assert.equal((await storeIncomingMessage(db, userMessage)).stored, true);
    assert.equal((await storeBotMessage(db, {
      chat,
      message_id: 2,
      date: nowSeconds + 1,
      text: "Могу предложить шахматы как спокойную игру.",
    })).stored, true);
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'MIB source attribution test', ?)"
    ).bind(chatId, userId).run();

    const result = await processChatPersonalityMemory(
      { DB: db },
      chatId,
      {
        manual: true,
        modelRunner: async (_env, input) => {
          const payload = JSON.parse(input.messages.at(-1).content);
          assert.equal(payload.messages.length, 2);
          assert.equal(payload.messages[0].author, "P1");
          assert.equal(payload.messages[1].author, "MIB");
          assert.equal(payload.messages[1].message_id, "2");
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  profiles: [{
                    participant_key: "P1",
                    updates: {
                      self_reported: [{
                        text: "Предпочитает спокойные игры",
                        confidence: "high",
                        basis: "self_reported",
                        source_message_ids: ["1"],
                      }, {
                        // The wording is based on MIB's reply, not the user's statement.
                        text: "Предпочитает шахматы",
                        confidence: "high",
                        basis: "self_reported",
                        source_message_ids: ["2"],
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

    assert.equal(result.processed, 2);
    assert.equal(result.profilesUpdated, 1);
    const stored = await db.prepare(
      "SELECT profile FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, userId).first();
    assert.ok(stored);
    assert.deepEqual(
      stored.profile.self_reported.map(item => item.text),
      ["Предпочитает спокойные игры"],
      "a bot-authored source ID must be rejected for a human participant profile",
    );
    assert.deepEqual(
      stored.profile.self_reported[0].source_message_ids,
      ["1"],
    );
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close();
  }
});


test("personality memory includes current batch authors and reply targets outside the first 250-person directory page", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const chatId = -90000000001251;
  const baseUserId = 90000000001250;
  const now = new Date("2026-12-22T12:00:00.000Z");
  let capturedPayload = null;
  const fakeModel = async (_env, input) => {
    capturedPayload = JSON.parse(input.messages.at(-1).content);
    return {
      choices: [{
        message: {
          content: JSON.stringify({ profiles: [], third_party_opinions: [] }),
        },
      }],
    };
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "DELETE FROM users WHERE user_id BETWEEN ? AND ?"
    ).bind(baseUserId + 1, baseUserId + 251).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Large participant directory test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Large participant directory test', ?)"
    ).bind(chatId, baseUserId + 1).run();
    await db.pool.query(
      "INSERT INTO users (user_id, username, first_name) " +
      "SELECT $1::bigint + n, 'directory_' || n, 'Member ' || n FROM generate_series(1, 251) AS n",
      [baseUserId],
    );
    await db.pool.query(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind, reply_to_message_id) " +
      "SELECT $1::bigint, n, $2::bigint + 200 + n, 'user', $3::timestamptz + (n * INTERVAL '1 second'), " +
      "'Message from a current-batch member ' || n, 'text', CASE WHEN n = 2 THEN 100 ELSE NULL END " +
      "FROM generate_series(1, 50) AS n " +
      "UNION ALL " +
      "SELECT $1::bigint, n + 50, $2::bigint + n, 'user', $3::timestamptz + ((n + 50) * INTERVAL '1 second'), " +
      "'Older directory member ' || n, 'text', NULL FROM generate_series(1, 49) AS n " +
      "UNION ALL " +
      "SELECT $1::bigint, 100, $2::bigint + 251, 'user', $3::timestamptz + INTERVAL '100 seconds', " +
      "'Reply parent from participant 251', 'text', NULL " +
      "UNION ALL " +
      "SELECT $1::bigint, n + 100, $2::bigint + n + 49, 'user', $3::timestamptz + ((n + 100) * INTERVAL '1 second'), " +
      "'Remaining directory member ' || n, 'text', NULL FROM generate_series(1, 151) AS n",
      [chatId, baseUserId, now],
    );

    const result = await processChatPersonalityMemory(
      { DB: db },
      chatId,
      { manual: true, modelRunner: fakeModel },
    );

    assert.equal(result.processed, 50);
    assert.equal(capturedPayload.messages.length, 50);
    assert.equal(capturedPayload.participants.length, 251,
      "the general 250-person directory cap must not exclude required batch identities");
    assert.ok(capturedPayload.messages.every(message => message.author !== "UNKNOWN"));
    const replyMessage = capturedPayload.messages.find(message => message.message_id === "2");
    assert.equal(replyMessage.author, "P202");
    assert.equal(replyMessage.reply.author, "P251",
      "a reply target outside the first 250 users must still receive a stable alias");
    assert.match(replyMessage.reply.text, /participant 251/u);
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id BETWEEN ? AND ?")
      .bind(baseUserId + 1, baseUserId + 251).run().catch(() => {});
    await db.close().catch(() => {});
  }
});
