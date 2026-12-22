import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { storeIncomingMessage } from "../src/message-memory.js";
import { createChatAgentTools } from "../src/agent-tools.js";

const databaseUrl = process.env.DATABASE_URL;

test("group agent retrieves another participant's source-linked profile and filters blocked opinion authors", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const chatId = -9000000000821;
  const aliceId = 9000000000821;
  const bobId = 9000000000822;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const chat = { id: chatId, type: "supergroup", title: "Participant profile tool integration test" };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM blocked_users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Participant profile tool integration test', ?)"
    ).bind(chatId, aliceId).run();

    assert.equal((await storeIncomingMessage(db, {
      chat,
      from: { id: aliceId, username: "profile_author_alice", first_name: "Alice" },
      message_id: 1,
      date: nowSeconds,
      text: "Я считаю Боба надёжным партнёром по игре.",
    })).stored, true);
    assert.equal((await storeIncomingMessage(db, {
      chat,
      from: { id: bobId, username: "profile_subject_bob", first_name: "Bob" },
      message_id: 2,
      date: nowSeconds + 1,
      text: "Мне нравятся стратегические игры и спокойные обсуждения.",
    })).stored, true);
    assert.equal((await storeIncomingMessage(db, {
      chat,
      from: { id: aliceId, username: "profile_author_alice", first_name: "Alice" },
      message_id: 3,
      date: nowSeconds + 2,
      text: "Позже я добавил ещё один комментарий о Бобе.",
    })).stored, true);
    assert.equal((await storeIncomingMessage(db, {
      chat,
      from: { id: bobId, username: "profile_subject_bob", first_name: "Bob" },
      message_id: 4,
      date: nowSeconds + 3,
      text: "Да, отвечаю на твою идею.",
      reply_to_message: { message_id: 1 },
    })).stored, true);
    assert.equal((await storeIncomingMessage(db, {
      chat,
      from: { id: aliceId, username: "profile_author_alice", first_name: "Alice" },
      message_id: 5,
      date: nowSeconds + 4,
      text: "Спасибо, попробуем.",
      reply_to_message: { message_id: 4 },
    })).stored, true);

    const bobProfile = {
      self_reported: [],
      interests: [{
        text: "Интересуется стратегическими играми",
        confidence: "high",
        basis: "self_reported",
        source_message_ids: ["2"],
      }],
      communication_style: [],
      values: [],
      observed_behaviors: [],
      personality_traits: [],
      third_party_opinions: [{
        text: "Считает Боба надёжным партнёром по игре",
        by_user_id: String(aliceId),
        confidence: "unverified",
        source_message_ids: ["1"],
      }],
    };
    await db.prepare(
      "INSERT INTO participant_profiles " +
      "(chat_id, user_id, profile, revision, analyzed_through_message_id, created_at, updated_at) " +
      "VALUES (?, ?, ?::jsonb, 1, 3, NOW(), NOW())"
    ).bind(chatId, bobId, JSON.stringify(bobProfile)).run();

    const toolset = createChatAgentTools({ db, chatId, currentMessageId: 6 });
    const defaultResult = await toolset.execute("get_chat_participant_profile", {
      participant: "@profile_subject_bob",
    });
    assert.equal(defaultResult.found, true);
    assert.equal(defaultResult.ambiguous, false);
    assert.equal(defaultResult.participant.username, "@profile_subject_bob");
    assert.equal(defaultResult.profile_available, true);
    assert.deepEqual(defaultResult.facts.interests[0].source_message_ids, ["2"]);
    assert.equal("third_party_opinions" in defaultResult, false);
    assert.doesNotMatch(JSON.stringify(defaultResult), new RegExp(String(aliceId) + "|" + String(bobId)));

    const asOfToolset = createChatAgentTools({ db, chatId, currentMessageId: 3 });
    const asOfProfile = await asOfToolset.execute("get_chat_participant_profile", {
      participant: "@profile_subject_bob",
    });
    assert.equal(asOfProfile.found, true);
    const storedProfileBoundary = await db.prepare(
      "SELECT analyzed_through_message_id::text AS analyzed_through_message_id " +
      "FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, bobId).first();
    assert.equal(storedProfileBoundary.analyzed_through_message_id, "3");
    assert.equal(asOfProfile.profile_available, false,
      "the profile synthesized through message 3 must not leak into a response to message 3: " + JSON.stringify(asOfProfile));
    assert.equal(asOfProfile.profile_revision, null);
    assert.deepEqual(asOfProfile.facts.interests, []);

    const withOpinions = await toolset.execute("get_chat_participant_profile", {
      participant: "Bob",
      include_third_party_opinions: true,
    });
    assert.deepEqual(withOpinions.third_party_opinions, [{
      text: "Считает Боба надёжным партнёром по игре",
      author: "@profile_author_alice",
      status: "unverified_opinion",
      source_message_count: 1,
      source_message_ids: ["1"],
    }]);

    const interactions = await toolset.execute("get_chat_pair_interactions", {
      participant_a: "@profile_author_alice",
      participant_b: "Bob",
    });
    assert.deepEqual(interactions.direct_reply_counts, {
      a_replied_to_b: 1,
      b_replied_to_a: 1,
      total: 2,
    });
    assert.equal(interactions.returned_examples, 2);
    assert.equal(interactions.examples[0].direction, "b_replied_to_a");
    assert.equal(interactions.examples[0].message.message_id, "4");
    assert.equal(interactions.examples[0].replied_to.message_id, "1");
    assert.equal(interactions.examples[1].direction, "a_replied_to_b");
    assert.equal(interactions.examples[1].message.message_id, "5");
    assert.equal(interactions.examples[1].replied_to.message_id, "4");
    assert.match(interactions.interpretation_note, /не доказывает/u);
    assert.equal(interactions.examples.every(example => example.message.text_available && example.replied_to.text_available), true);
    const storedInteractionEvents = await db.prepare(
      "SELECT source_message_id::text AS source_message_id, target_message_id::text AS target_message_id, " +
      "actor_user_id::text AS actor_user_id, target_user_id::text AS target_user_id " +
      "FROM participant_interaction_events WHERE chat_id = ? ORDER BY source_message_id"
    ).bind(chatId).all();
    assert.deepEqual(storedInteractionEvents.results, [
      { source_message_id: "4", target_message_id: "1", actor_user_id: String(bobId), target_user_id: String(aliceId) },
      { source_message_id: "5", target_message_id: "4", actor_user_id: String(aliceId), target_user_id: String(bobId) },
    ]);

    // Ordinary message retention may remove the reply text and its parent text,
    // while the text-free event journal keeps the explicit reply edges.
    await db.prepare("DELETE FROM messages WHERE chat_id = ? AND user_id = ?")
      .bind(chatId, bobId).run();
    const durableInteractions = await toolset.execute("get_chat_pair_interactions", {
      participant_a: "@profile_author_alice",
      participant_b: "Bob",
    });
    assert.deepEqual(durableInteractions.direct_reply_counts, {
      a_replied_to_b: 1,
      b_replied_to_a: 1,
      total: 2,
    });
    assert.equal(durableInteractions.returned_examples, 2);
    assert.equal(durableInteractions.examples[0].source_message_available, false,
      "the reply source can be absent while its metadata event remains durable");
    assert.equal(durableInteractions.examples[0].target_message_available, true);
    assert.equal(durableInteractions.examples[1].source_message_available, true);
    assert.equal(durableInteractions.examples[1].target_message_available, false,
      "a removed reply target must not erase the fact that Telegram recorded a reply to it");
    assert.equal(durableInteractions.examples[1].replied_to.text, null);

    // Ordinary message retention may remove every source row while the
    // durable participant profile must remain independently discoverable.
    const unavailableSource = await toolset.execute("get_chat_message_contexts", {
      message_ids: [2],
    });
    assert.equal(unavailableSource.found_count, 0);
    assert.deepEqual(unavailableSource.missing_message_ids, ["2"],
      "the removed source must be reported as unavailable rather than fabricated");
    const retainedProfile = await toolset.execute("get_chat_participant_profile", {
      participant: "@profile_subject_bob",
    });
    assert.equal(retainedProfile.found, true);
    assert.equal(retainedProfile.profile_available, true);
    assert.equal(retainedProfile.participant.message_count, 0);
    assert.equal(retainedProfile.participant.last_message_at, null);
    assert.deepEqual(retainedProfile.facts.interests[0].source_message_ids, ["2"],
      "retention removes source rows, not the durable profile fact and its opaque source ID");

    await db.prepare(
      "INSERT INTO blocked_users (user_id, blocked_by) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING"
    ).bind(aliceId, bobId).run();
    const remainingEventsAfterBlock = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(Number(remainingEventsAfterBlock.count), 0,
      "blocking either participant must purge all durable interaction metadata");
    const afterBlock = await toolset.execute("get_chat_participant_profile", {
      participant: "@profile_subject_bob",
      include_third_party_opinions: true,
    });
    assert.deepEqual(afterBlock.third_party_opinions, [],
      "opinions authored by a blocked participant must not be returned");
    assert.equal(afterBlock.third_party_opinion_count, 0,
      "counts must not reveal the existence of blocked-authored opinions");
    const blockedAuthor = await toolset.execute("get_chat_participant_profile", {
      participant: "@profile_author_alice",
    });
    assert.equal(blockedAuthor.found, false,
      "blocked participants must not be discoverable through the profile tool");
    const blockedPair = await toolset.execute("get_chat_pair_interactions", {
      participant_a: "@profile_author_alice",
      participant_b: "Bob",
    });
    assert.equal(blockedPair.found, false,
      "blocked participants must not be included in pair-interaction results");
  } finally {
    await db.prepare("DELETE FROM blocked_users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run().catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run().catch(() => {});
    await db.close();
  }
});


test("interaction events use Telegram reply metadata when the parent text is absent and reconcile edits idempotently", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const chatId = -9000000000831;
  const aliceId = 9000000000831;
  const bobId = 9000000000832;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const chat = { id: chatId, type: "supergroup", title: "Interaction event lifecycle test" };
  const alice = { id: aliceId, username: "interaction_alice", first_name: "Alice" };
  const bob = { id: bobId, username: "interaction_bob", first_name: "Bob" };
  const replyToAlice = messageId => ({
    message_id: messageId,
    from: alice,
  });

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM blocked_users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Interaction event lifecycle test', ?)"
    ).bind(chatId, aliceId).run();
    await db.prepare(
      "UPDATE participant_interaction_journal_state SET started_at = TO_TIMESTAMP(?) WHERE chat_id = ?"
    ).bind(nowSeconds, chatId).run();

    // Message 9001 itself is deliberately absent from messages. Telegram still
    // supplies its author in reply_to_message.from, which is sufficient to
    // record the fact of the direct reply without storing any text.
    const firstReply = {
      chat, from: bob, message_id: 2, date: nowSeconds + 1,
      text: "Ответ без сохранённого родительского текста.",
      reply_to_message: replyToAlice(9001),
    };
    assert.equal((await storeIncomingMessage(db, firstReply)).stored, true);
    const firstEvent = await db.prepare(
      "SELECT source_message_id::text AS source_message_id, target_message_id::text AS target_message_id, " +
      "actor_user_id::text AS actor_user_id, target_user_id::text AS target_user_id " +
      "FROM participant_interaction_events WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.deepEqual(firstEvent, {
      source_message_id: "2",
      target_message_id: "9001",
      actor_user_id: String(bobId),
      target_user_id: String(aliceId),
    });

    const toolset = createChatAgentTools({ db, chatId, currentMessageId: 10 });
    const eventOnlyTarget = await toolset.execute("get_chat_pair_interactions", {
      participant_a: "@interaction_bob",
      participant_b: "Alice",
    });
    assert.equal(eventOnlyTarget.found, true,
      "a reply target with no stored messages must still be discoverable through the durable event");
    assert.deepEqual(eventOnlyTarget.direct_reply_counts, {
      a_replied_to_b: 1,
      b_replied_to_a: 0,
      total: 1,
    });
    assert.equal(eventOnlyTarget.examples[0].source_message_available, true);
    assert.equal(eventOnlyTarget.examples[0].target_message_available, false);
    assert.equal(eventOnlyTarget.examples[0].replied_to.message_id, "9001");

    const duplicate = await storeIncomingMessage(db, firstReply);
    assert.equal(duplicate.duplicate, true);
    const eventCount = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(Number(eventCount.count), 1, "duplicate Telegram updates must not duplicate interaction events");

    const columns = await db.prepare(
      "SELECT column_name FROM information_schema.columns " +
      "WHERE table_schema = current_schema() AND table_name = 'participant_interaction_events'"
    ).all();
    const columnNames = columns.results.map(row => row.column_name);
    assert.equal(columnNames.includes("text"), false,
      "durable interaction records must not contain message text");

    const editedReply = await storeIncomingMessage(db, {
      chat, from: bob, message_id: 2, date: nowSeconds + 1, edit_date: nowSeconds + 3,
      text: "Ответ отредактирован и теперь указывает на другую реплику.",
      reply_to_message: replyToAlice(9002),
    }, true);
    assert.equal(editedReply.edited, true);
    const updatedEvent = await db.prepare(
      "SELECT target_message_id::text AS target_message_id FROM participant_interaction_events " +
      "WHERE chat_id = ? AND source_message_id = 2"
    ).bind(chatId).first();
    assert.equal(updatedEvent.target_message_id, "9002",
      "editing the Telegram reply target must update the existing event rather than create a second one");

    await storeIncomingMessage(db, {
      chat, from: bob, message_id: 2, date: nowSeconds + 1, edit_date: nowSeconds + 4,
      text: "Это больше не ответ на другое сообщение.",
    }, true);
    const removedByEdit = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events " +
      "WHERE chat_id = ? AND source_message_id = 2"
    ).bind(chatId).first();
    assert.equal(Number(removedByEdit.count), 0,
      "an edit that removes the reply relationship must remove the old event");

    await storeIncomingMessage(db, {
      chat, from: bob, message_id: 3, date: nowSeconds + 5,
      text: "Ещё один ответ.",
      reply_to_message: replyToAlice(9003),
    });
    await storeIncomingMessage(db, {
      chat, from: bob, message_id: 3, date: nowSeconds + 5,
      text: "",
    }, true);
    const removedMessageEvent = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events " +
      "WHERE chat_id = ? AND source_message_id = 3"
    ).bind(chatId).first();
    assert.equal(Number(removedMessageEvent.count), 0,
      "removing the source message must also remove the event it authored");

    await storeIncomingMessage(db, {
      chat, from: bob, message_id: 4, date: nowSeconds + 6,
      text: "Ответ до блокировки.",
      reply_to_message: replyToAlice(9004),
    });
    await storeIncomingMessage(db, {
      chat, from: bob, message_id: 5, date: nowSeconds + 7,
      text: "Ответ на сообщение MIB не должен считаться взаимодействием двух участников.",
      reply_to_message: {
        message_id: 9005,
        from: { id: 999999999999, is_bot: true, username: "mib_test_bot" },
      },
    });
    const botReplyEvent = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events " +
      "WHERE chat_id = ? AND source_message_id = 5"
    ).bind(chatId).first();
    assert.equal(Number(botReplyEvent.count), 0,
      "replies to MIB or another bot must not be classified as participant-to-participant interactions");
    const beforeBlock = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(Number(beforeBlock.count), 1);

    await db.prepare(
      "INSERT INTO blocked_users (user_id, blocked_by) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING"
    ).bind(aliceId, bobId).run();
    const afterBlock = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(Number(afterBlock.count), 0,
      "blocking either the author or the reply target must purge the user's interaction history");

    await db.prepare("DELETE FROM blocked_users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run();
    const afterUnblock = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(Number(afterUnblock.count), 0,
      "unblocking must not recreate deleted interaction records");

    await storeIncomingMessage(db, {
      chat, from: bob, message_id: 4, date: nowSeconds + 6, edit_date: nowSeconds + 12,
      text: "Edited after unblock; the purged interaction must stay gone.",
      reply_to_message: replyToAlice(9004),
    }, true);
    const afterUnblockEdit = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events " +
      "WHERE chat_id = ? AND source_message_id = 4"
    ).bind(chatId).first();
    assert.equal(Number(afterUnblockEdit.count), 0,
      "editing a source message after unblock must not recreate a purged event");

    const legacyDate = nowSeconds - 2 * 86400;
    await storeIncomingMessage(db, {
      chat, from: alice, message_id: 6, date: legacyDate,
      text: "Legacy parent from before the journal was enabled.",
    });
    await storeIncomingMessage(db, {
      chat, from: bob, message_id: 7, date: legacyDate + 1,
      text: "Legacy reply received after migration; it must not be backfilled.",
      reply_to_message: { message_id: 6, from: alice },
    });
    const legacyEventBeforeEdit = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events " +
      "WHERE chat_id = ? AND source_message_id = 7"
    ).bind(chatId).first();
    assert.equal(Number(legacyEventBeforeEdit.count), 0,
      "a reply whose original message date predates journal activation must not be recorded");
    await storeIncomingMessage(db, {
      chat, from: bob, message_id: 7, date: legacyDate + 1, edit_date: nowSeconds + 20,
      text: "Legacy reply edited after journal activation.",
      reply_to_message: { message_id: 6, from: alice },
    }, true);
    const legacyEventAfterEdit = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM participant_interaction_events " +
      "WHERE chat_id = ? AND source_message_id = 7"
    ).bind(chatId).first();
    assert.equal(Number(legacyEventAfterEdit.count), 0,
      "editing a pre-journal reply must never import it into the durable journal");
  } finally {
    await db.prepare("DELETE FROM blocked_users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run().catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run().catch(() => {});
    await db.close();
  }
});

test("pair interaction memory reports six observed rolling 30-day windows", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const chatId = -9000000000841;
  const aliceId = 9000000000841;
  const bobId = 9000000000842;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const chat = { id: chatId, type: "supergroup", title: "Interaction timeline test" };
  const alice = { id: aliceId, username: "timeline_alice", first_name: "Alice" };
  const bob = { id: bobId, username: "timeline_bob", first_name: "Bob" };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM blocked_users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Interaction timeline test', ?)"
    ).bind(chatId, aliceId).run();
    await db.prepare(
      "UPDATE participant_interaction_journal_state " +
      "SET started_at = NOW() - INTERVAL '220 days' WHERE chat_id = ?"
    ).bind(chatId).run();

    const events = [
      { messageId: 50, daysAgo: 225, actor: bob, target: alice, parentId: 9050 },
      { messageId: 100, daysAgo: 165, actor: alice, target: bob, parentId: 9100 },
      { messageId: 200, daysAgo: 95, actor: bob, target: alice, parentId: 9200 },
      { messageId: 300, daysAgo: 42, actor: alice, target: bob, parentId: 9300 },
      { messageId: 400, daysAgo: 12, actor: bob, target: alice, parentId: 9400 },
    ];
    for (const event of events) {
      const stored = await storeIncomingMessage(db, {
        chat, from: event.actor, message_id: event.messageId,
        date: nowSeconds - event.daysAgo * 86400,
        text: "A direct Telegram reply between the pair.",
        reply_to_message: { message_id: event.parentId, from: event.target },
      });
      assert.equal(stored.stored, true);
    }
    await storeIncomingMessage(db, {
      chat, from: alice, message_id: 500, date: nowSeconds,
      text: "Current question about the pair.",
    });

    const toolset = createChatAgentTools({ db, chatId, currentMessageId: 500 });
    const result = await toolset.execute("get_chat_pair_interactions", {
      participant_a: "@timeline_alice", participant_b: "@timeline_bob",
    });

    assert.equal(result.found, true);
    assert.deepEqual(result.direct_reply_counts, {
      a_replied_to_b: 2, b_replied_to_a: 2, total: 4,
    }, "the pre-journal reply must not enter the durable count");
    assert.equal(result.activity_by_30_day_window.length, 6);
    assert.deepEqual(result.activity_by_30_day_window.map(window => window.total),
      [1, 0, 1, 0, 1, 1]);
    assert.deepEqual(result.activity_by_30_day_window.map(window =>
      [window.a_replied_to_b, window.b_replied_to_a]),
      [[1, 0], [0, 0], [0, 1], [0, 0], [1, 0], [0, 1]]);
    assert.equal(result.activity_by_30_day_window.every(window => window.partial === false), true);
    assert.ok(result.journal_started_at);

    await db.prepare(
      "UPDATE participant_interaction_journal_state SET started_at = NOW() - INTERVAL '45 days' WHERE chat_id = ?"
    ).bind(chatId).run();
    const partialCoverage = await toolset.execute("get_chat_pair_interactions", {
      participant_a: "@timeline_alice", participant_b: "@timeline_bob",
    });
    assert.deepEqual(partialCoverage.direct_reply_counts, {
      a_replied_to_b: 1, b_replied_to_a: 1, total: 2,
    }, "events before the journal start must be excluded when the coverage window moves");
    assert.equal(partialCoverage.activity_by_30_day_window.length, 2,
      "only the two 30-day windows overlapping the 45-day observation history should be returned");
    assert.deepEqual(partialCoverage.activity_by_30_day_window.map(window => window.total), [1, 1]);
    assert.deepEqual(partialCoverage.activity_by_30_day_window.map(window => window.partial), [true, false],
      "the oldest observed 30-day interval must be clipped and marked partial");

    const futureJournalState = await db.prepare(
      "UPDATE participant_interaction_journal_state SET started_at = NOW() + INTERVAL '30 seconds' " +
      "WHERE chat_id = ? RETURNING started_at::text AS started_at"
    ).bind(chatId).first();
    const beforeObservation = await toolset.execute("get_chat_pair_interactions", {
      participant_a: "@timeline_alice", participant_b: "@timeline_bob",
    });
    assert.deepEqual(beforeObservation.direct_reply_counts, {
      a_replied_to_b: 0, b_replied_to_a: 0, total: 0,
    }, "messages dated before the journal boundary are not counted");
    assert.deepEqual(beforeObservation.activity_by_30_day_window, [],
      "no activity window exists until observation has actually begun");
    assert.equal(beforeObservation.journal_started_at, futureJournalState.started_at,
      "the journal boundary remains visible even before the first observable window begins");
  } finally {
    await db.prepare("DELETE FROM blocked_users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run().catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(aliceId, bobId).run().catch(() => {});
    await db.close();
  }
});
