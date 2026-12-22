import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { enforceMessageRetention, getRecentDialogueContext, hasStoredBotReply, storeBotMessage, storeIncomingMessage } from "../src/message-memory.js";
import { createHistoryAnalysisJob } from "../src/history-analysis-jobs.js";
import { claimTelegramUpdate } from "../src/telegram-update-receipts.js";
import { claimTelegramUpdateTask, prepareTelegramUpdateResponse, claimTelegramUpdateTaskDelivery, getTelegramUpdateTask } from "../src/telegram-update-tasks.js";
import { processChatMemory } from "../src/thematic-memory.js";

const databaseUrl = process.env.DATABASE_URL;

test("ordinary Telegram message persistence and fragment checkpoint commit atomically", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000199;
  const updateId = 900000000000199;
  const token = "atomic-telegram-delivery";
  const nowSeconds = Math.floor(Date.now() / 1000);
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id = ?").bind(updateId).run();
    assert.equal((await claimTelegramUpdate(db, updateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId, chatId, commandName: "search", persistHistory: true, token,
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(db, updateId, token, ["Part one", "Part two"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, updateId, token));

    const first = await storeBotMessage(db, {
      chat: { id: chatId, type: "supergroup", title: "Atomic delivery checkpoint test" },
      message_id: 8801, date: nowSeconds, text: "Part one",
    }, {
      persistHistory: true,
      telegramTaskDelivery: { updateId, token, expectedPartIndex: 0 },
    });
    assert.equal(first.stored, true);
    assert.equal(first.deliveryCheckpointed, true);

    const task = await getTelegramUpdateTask(db, updateId);
    assert.equal(task.next_part_index, 1);
    assert.deepEqual(task.telegram_message_ids, [8801]);
    const stored = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ? AND message_id = 8801"
    ).bind(chatId).first();
    assert.equal(Number(stored.count), 1);

    await assert.rejects(
      storeBotMessage(db, {
        chat: { id: chatId, type: "supergroup", title: "Atomic delivery checkpoint test" },
        message_id: 8802, date: nowSeconds, text: "Must roll back",
      }, {
        persistHistory: true,
        telegramTaskDelivery: { updateId, token: "stale-owner", expectedPartIndex: 1 },
      }),
      /checkpoint could not be committed with its message/,
    );
    const rolledBack = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ? AND message_id = 8802"
    ).bind(chatId).first();
    assert.equal(Number(rolledBack.count), 0);

    const noHistoryUpdateId = updateId + 1;
    assert.equal((await claimTelegramUpdate(db, noHistoryUpdateId)).claimed, true);
    assert.equal((await claimTelegramUpdateTask(db, {
      updateId: noHistoryUpdateId, chatId, commandName: "stats", persistHistory: false, token: "no-history-atomic",
    })).claimed, true);
    assert.equal(await prepareTelegramUpdateResponse(db, noHistoryUpdateId, "no-history-atomic", ["Private reply"]), true);
    assert.ok(await claimTelegramUpdateTaskDelivery(db, noHistoryUpdateId, "no-history-atomic"));
    const privateResult = await storeBotMessage(db, {
      chat: { id: chatId, type: "supergroup", title: "Atomic delivery checkpoint test" },
      message_id: 8803, date: nowSeconds, text: "Private reply",
    }, {
      persistHistory: false,
      telegramTaskDelivery: { updateId: noHistoryUpdateId, token: "no-history-atomic", expectedPartIndex: 0 },
    });
    assert.equal(privateResult.deliveryCheckpointed, true);
    const noHistoryTask = await getTelegramUpdateTask(db, noHistoryUpdateId);
    assert.equal(noHistoryTask.next_part_index, 1);
    assert.deepEqual(noHistoryTask.telegram_message_ids, [8803]);
    const privateStored = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ? AND message_id = 8803"
    ).bind(chatId).first();
    assert.equal(Number(privateStored.count), 0);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM mib_telegram_update_receipts WHERE update_id IN (?, ?)").bind(updateId, updateId + 1).run().catch(() => {});
    await db.close();
  }
});

test("unified memory stores only conversational text and captions, with idempotent participant stats", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000001;
  const userId = 9000000000001;
  const nowSeconds = Math.floor(Date.now() / 1000);
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind("message-memory-delivery-owner").run();

    const incoming = {
      chat: { id: chatId, type: "supergroup", title: "Memory integration test" },
      from: { id: userId, username: "memory_tester", first_name: "Memory" },
      message_id: 101,
      date: nowSeconds,
      text: "Original participant message",
    };
    const first = await storeIncomingMessage(db, incoming);
    const duplicate = await storeIncomingMessage(db, incoming);
    assert.equal(first.stored, true);
    assert.equal(duplicate.duplicate, true);
    const automaticMemoryQueues = await db.prepare(
      "SELECT " +
      "(SELECT COUNT(*)::integer FROM chat_personality_memory_state WHERE chat_id = ?) AS profiles, " +
      "(SELECT COUNT(*)::integer FROM chat_memory_state WHERE chat_id = ?) AS topics"
    ).bind(chatId, chatId).first();
    assert.equal(Number(automaticMemoryQueues.profiles), 0);
    assert.equal(Number(automaticMemoryQueues.topics), 0);


    const edited = await storeIncomingMessage(db, {
      ...incoming,
      text: "Edited participant message",
      edit_date: nowSeconds + 1,
    }, true);
    assert.equal(edited.edited, true);

    const caption = await storeIncomingMessage(db, {
      ...incoming,
      message_id: 102,
      photo: [{ file_id: "must-not-be-stored" }],
      text: undefined,
      caption: "A caption, without its photo payload",
    });
    assert.equal(caption.stored, true);

    const mediaOnly = await storeIncomingMessage(db, {
      ...incoming,
      message_id: 103,
      text: undefined,
      photo: [{ file_id: "must-not-be-stored" }],
    });
    assert.equal(mediaOnly.stored, false);

    const conversationalCommand = await storeIncomingMessage(db, {
      ...incoming,
      message_id: 104,
      text: "/ask What did we decide about the airship?",
    });
    assert.equal(conversationalCommand.stored, false);

    const summaryCommand = await storeIncomingMessage(db, {
      ...incoming,
      message_id: 105,
      text: "/summary 24h",
    });
    assert.equal(summaryCommand.stored, false);

    const statsCommand = await storeIncomingMessage(db, {
      ...incoming,
      message_id: 106,
      text: "/stats 7d",
    });
    assert.equal(statsCommand.stored, false);

    const searchCommand = await storeIncomingMessage(db, {
      ...incoming,
      message_id: 107,
      text: "/search latest Archero 2 update",
    });
    assert.equal(searchCommand.stored, true);

    const ignoredSearchCommand = await storeIncomingMessage(db, {
      ...incoming,
      message_id: 118,
      text: "/search this request arrived while MIB was busy",
    }, false, { ignoreSlashCommand: true });
    assert.equal(ignoredSearchCommand.stored, true);

    const ordinaryWhileBusy = await storeIncomingMessage(db, {
      ...incoming,
      message_id: 119,
      text: "Ordinary message while MIB is busy",
    }, false, { ignoreSlashCommand: true });
    assert.equal(ordinaryWhileBusy.stored, true);

    const command = await storeIncomingMessage(db, {
      ...incoming,
      message_id: 108,
      text: "/authorize",
    });
    assert.equal(command.stored, false);

    const bot = await storeBotMessage(db, {
      chat: incoming.chat,
      message_id: 109,
      date: nowSeconds + 2,
      text: "MIB reply",
      reply_to_message: { message_id: 101 },
    });
    assert.equal(bot.stored, true);
    const commandReply = await storeBotMessage(db, {
      chat: incoming.chat,
      message_id: 110,
      date: nowSeconds + 3,
      text: "Stats report",
      reply_to_message: { message_id: 106 },
    }, { persistHistory: false });
    assert.equal(commandReply.stored, false);
    const searchReply = await storeBotMessage(db, {
      chat: incoming.chat,
      message_id: 111,
      date: nowSeconds + 4,
      text: "Search result with sources",
      reply_to_message: { message_id: 107 },
    });
    assert.equal(searchReply.stored, true);
    assert.equal(await hasStoredBotReply(db, chatId, 107), true);
    const deliveryJob = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 107,
      requesterUserId: userId,
      question: "Test asynchronous delivery checkpoint",
    });
    const deliveryToken = "message-memory-delivery-owner";
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'sending', processing_lock_token = ? WHERE id = ?"
    ).bind(deliveryToken, deliveryJob.id).run();
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(deliveryToken, Date.now() + 300000).run();
    const asyncReportPart = await storeBotMessage(db, {
      chat: incoming.chat,
      message_id: 112,
      date: nowSeconds + 5,
      text: "Long history report part",
      reply_to_message: { message_id: 102 },
    }, {
      persistHistory: true,
      historyDelivery: { jobId: deliveryJob.id, partIndex: 0, partCount: 1, processingLockToken: deliveryToken },
    });
    assert.equal(asyncReportPart.stored, true);
    assert.equal(asyncReportPart.deliveryCheckpointed, true);
    assert.equal(await hasStoredBotReply(db, chatId, 112), false);
    assert.equal(await hasStoredBotReply(db, chatId, 102), true);
    const reportCheckpoint = await db.prepare(
      "SELECT part_index, part_count, telegram_message_id FROM history_analysis_job_deliveries WHERE job_id = ?"
    ).bind(deliveryJob.id).first();
    assert.equal(Number(reportCheckpoint.part_index), 0);
    assert.equal(Number(reportCheckpoint.part_count), 1);
    assert.equal(Number(reportCheckpoint.telegram_message_id), 112);
    assert.equal(await hasStoredBotReply(db, chatId, 101), true);
    assert.equal(await hasStoredBotReply(db, chatId, 106), false);
    assert.equal(await hasStoredBotReply(db, chatId, 102), true);

    const rows = await db.prepare(
      "SELECT message_id, sender_type, text, content_kind FROM messages WHERE chat_id = ? ORDER BY message_id"
    ).bind(chatId).all();
    assert.deepEqual(rows.results.map(row => [Number(row.message_id), row.sender_type, row.text, row.content_kind]), [
      [101, "user", "Edited participant message", "text"],
      [102, "user", "A caption, without its photo payload", "caption"],
      [107, "user", "/search latest Archero 2 update", "text"],
      [109, "bot", "MIB reply", "text"],
      [111, "bot", "Search result with sources", "text"],
      [112, "bot", "Long history report part", "text"],
      [118, "user", "/search this request arrived while MIB was busy", "text"],
      [119, "user", "Ordinary message while MIB is busy", "text"],
    ]);

    const stats = await db.prepare(
      "SELECT total_messages, text_messages, caption_messages, unique_users FROM chat_daily_stats WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(Number(stats.total_messages), 5);
    assert.equal(Number(stats.text_messages), 4);
    assert.equal(Number(stats.caption_messages), 1);
    assert.equal(Number(stats.unique_users), 1);

    const userStats = await db.prepare(
      "SELECT total_messages FROM user_daily_stats WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, userId).first();
    assert.equal(Number(userStats.total_messages), 5);

    const context = await getRecentDialogueContext(db, chatId, 999, 50);
    assert.match(context, /Edited participant message/);
    assert.match(context, /Ordinary message while MIB is busy/);
    assert.match(context, /A caption, without its photo payload/);
    assert.match(context, /\/search latest Archero 2 update/);
    assert.match(context, /\/search this request arrived while MIB was busy/);
    assert.doesNotMatch(context, /\/ask|\/summary|\/stats/);
    assert.match(context, /Миб; message_id=109/);
    assert.match(context, /Миб; message_id=111/);
    assert.doesNotMatch(context, /must-not-be-stored|\/authorize/);

    const privateMessage = await storeIncomingMessage(db, {
      chat: { id: userId, type: "private", first_name: "Creator" },
      from: { id: userId, first_name: "Creator" },
      message_id: 1,
      date: nowSeconds,
      text: "Separate private Creator conversation",
    });
    assert.equal(privateMessage.stored, true);
    const privateChat = await db.prepare(
      "SELECT chat_type FROM chats WHERE chat_id = ?"
    ).bind(userId).first();
    assert.equal(privateChat.chat_type, "private");
    const privateHistory = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ?"
    ).bind(userId).first();
    assert.equal(Number(privateHistory.count), 1);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(chatId, userId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind("message-memory-delivery-owner").run();
    await db.close();
  }
});


test("editing or deleting a reply parent invalidates topics linked through replies", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000521;
  const userId = 9000000000521;
  const nowSeconds = Math.floor(Date.now() / 1000);
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();

    const chat = { id: chatId, type: "supergroup", title: "Reply dependency test" };
    const from = { id: userId, username: "reply_dependency", first_name: "Reply" };
    await storeIncomingMessage(db, {
      chat, from, message_id: 1001, date: nowSeconds - 60, text: "Original parent",
    });
    await storeIncomingMessage(db, {
      chat, from, message_id: 1002, date: nowSeconds - 30, text: "Reply source",
      reply_to_message: { message_id: 1001 },
    });
    const editedTopic = await db.prepare(
      "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status) " +
      "VALUES (?, 'edited_parent_context', 'Edited parent', 'Summary with parent context', 'active') RETURNING id"
    ).bind(chatId).first();
    await db.prepare(
      "INSERT INTO memory_topic_messages (chat_id, topic_id, message_id, relevance) VALUES (?, ?, 1002, 1)"
    ).bind(chatId, editedTopic.id).run();
    await db.prepare(
      "INSERT INTO chat_memory_state (chat_id, needs_processing, needs_rebuild) VALUES (?, FALSE, FALSE) " +
      "ON CONFLICT(chat_id) DO UPDATE SET needs_processing = FALSE, needs_rebuild = FALSE"
    ).bind(chatId).run();

    const edited = await storeIncomingMessage(db, {
      chat, from, message_id: 1001, date: nowSeconds - 60, edit_date: nowSeconds,
      text: "Corrected parent context",
    }, true);
    assert.equal(edited.edited, true);
    let topicState = await db.prepare(
      "SELECT status FROM memory_topics WHERE id = ?"
    ).bind(editedTopic.id).first();
    assert.equal(topicState.status, "stale");

    await db.prepare(
      "UPDATE memory_topics SET status = 'active' WHERE id = ?"
    ).bind(editedTopic.id).run();
    await db.prepare(
      "UPDATE chat_memory_state SET needs_processing = FALSE, needs_rebuild = FALSE WHERE chat_id = ?"
    ).bind(chatId).run();

    await storeIncomingMessage(db, {
      chat, from, message_id: 1003, date: nowSeconds + 1, text: "Parent to delete",
    });
    await storeIncomingMessage(db, {
      chat, from, message_id: 1004, date: nowSeconds + 2, text: "Reply to deleted parent",
      reply_to_message: { message_id: 1003 },
    });
    const deletedTopic = await db.prepare(
      "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status) " +
      "VALUES (?, 'deleted_parent_context', 'Deleted parent', 'Summary with deleted parent context', 'active') RETURNING id"
    ).bind(chatId).first();
    await db.prepare(
      "INSERT INTO memory_topic_messages (chat_id, topic_id, message_id, relevance) VALUES (?, ?, 1004, 1)"
    ).bind(chatId, deletedTopic.id).run();
    await db.prepare(
      "UPDATE chat_memory_state SET needs_processing = FALSE, needs_rebuild = FALSE WHERE chat_id = ?"
    ).bind(chatId).run();

    const removed = await storeIncomingMessage(db, {
      chat, from, message_id: 1003, date: nowSeconds + 1,
    }, true);
    assert.equal(removed.removed, true);
    topicState = await db.prepare(
      "SELECT status FROM memory_topics WHERE id = ?"
    ).bind(deletedTopic.id).first();
    assert.equal(topicState.status, "stale");
    const memoryState = await db.prepare(
      "SELECT needs_processing, needs_rebuild FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(memoryState.needs_processing, false);
    assert.equal(memoryState.needs_rebuild, true);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});

test("daily participant statistics survive message-history deletion and exclude MIB replies", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000004;
  const userA = 9000000000004;
  const userB = 9000000000005;
  const today = new Date();
  const dayStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 2);
  const from = new Date(dayStart).toISOString();
  const to = new Date(dayStart + 86400000).toISOString();
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(userA, userB).run();

    const chat = { id: chatId, type: "supergroup", title: "Persistent statistics test" };
    await storeIncomingMessage(db, {
      chat, from: { id: userA, username: "alpha", first_name: "Alpha" },
      message_id: 1, date: dayStart / 1000 + 3600, text: "First participant message",
    });
    await storeIncomingMessage(db, {
      chat, from: { id: userA, username: "alpha", first_name: "Alpha" },
      message_id: 2, date: dayStart / 1000 + 7200, text: "Second participant message",
    });
    await storeIncomingMessage(db, {
      chat, from: { id: userB, username: "beta", first_name: "Beta" },
      message_id: 3, date: dayStart / 1000 + 10800, caption: "Participant caption",
    });
    await storeBotMessage(db, {
      chat, message_id: 4, date: dayStart / 1000 + 14400, text: "MIB reply",
    });

    await db.prepare("DELETE FROM messages WHERE chat_id = ?").bind(chatId).run();

    const { buildStats } = await import("../src/index.js");
    const report = await buildStats(db, chatId, { from, to, label: "Full UTC day" });
    assert.match(report, /Сообщений: <b>3<\/b>/);
    assert.match(report, /Активных участников: <b>2<\/b>/);
    assert.match(report, /@alpha — <b>2<\/b>/);
    assert.match(report, /@beta — <b>1<\/b>/);
    assert.doesNotMatch(report, /MIB reply/);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)").bind(userA, userB).run();
    await db.close();
  }
});

test("per-chat retention trims 2,000 oldest rows at the 27,000 high-water mark", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000002;
  const nowSeconds = Math.floor(Date.now() / 1000);
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Retention integration test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Retention integration test', ?)"
    ).bind(chatId, Math.abs(chatId)).run();
    await db.pool.query(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "SELECT $1, n, NULL, 'bot', NOW() - (($2 - n) * INTERVAL '1 second'), 'seed', 'text' " +
      "FROM generate_series(1, 26999) AS n",
      [chatId, 26999],
    );
    const interactionActorId = 9000000000004;
    const interactionTargetId = 9000000000005;
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'retention_reply_actor', 'Actor'), (?, 'retention_reply_target', 'Target')"
    ).bind(interactionActorId, interactionTargetId).run();
    await db.prepare(
      "UPDATE messages SET sender_type = 'user', user_id = ? WHERE chat_id = ? AND message_id = 1"
    ).bind(interactionTargetId, chatId).run();
    await db.prepare(
      "UPDATE messages SET sender_type = 'user', user_id = ?, reply_to_message_id = 1 " +
      "WHERE chat_id = ? AND message_id = 2"
    ).bind(interactionActorId, chatId).run();
    await db.prepare(
      "INSERT INTO participant_interaction_events " +
      "(chat_id, source_message_id, target_message_id, actor_user_id, target_user_id, occurred_at) " +
      "SELECT ?, 2, 1, ?, ?, message_date FROM messages WHERE chat_id = ? AND message_id = 2"
    ).bind(chatId, interactionActorId, interactionTargetId, chatId).run();
    await db.prepare(
      "UPDATE messages SET reply_to_message_id = 3 WHERE chat_id = ? AND message_id = 26999"
    ).bind(chatId).run();
    const replyTopic = await db.prepare(
      "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status) " +
      "VALUES (?, 'retention_reply_context', 'Reply context', 'Parent context', 'active') RETURNING id"
    ).bind(chatId).first();
    await db.prepare(
      "INSERT INTO memory_topic_messages (chat_id, topic_id, message_id, relevance) VALUES (?, ?, 26999, 1)"
    ).bind(chatId, replyTopic.id).run();

    const deliveredJobId = "00000000-0000-4000-8000-000000000001";
    const activeJobId = "00000000-0000-4000-8000-000000000002";
    await db.prepare(
      "INSERT INTO history_analysis_jobs (id, chat_id, request_message_id, question, status, message_count, send_claimed_at) " +
      "VALUES (?, ?, 40001, '', 'sending', 1, NOW()), (?, ?, 40002, '', 'running', 1, NULL)"
    ).bind(deliveredJobId, chatId, activeJobId, chatId).run();
    await db.prepare(
      "INSERT INTO history_analysis_job_messages (job_id, ordinal, chat_id, message_id) " +
      "VALUES (?, 1, ?, 1), (?, 1, ?, 2)"
    ).bind(deliveredJobId, chatId, activeJobId, chatId).run();
    // Keep a profile cursor, but let retention operate independently of it.
    await db.prepare(
      "INSERT INTO chat_personality_memory_state " +
      "(chat_id, last_processed_message_id, needs_processing) VALUES (?, 26999, FALSE)"
    ).bind(chatId).run();

    const stored = await storeBotMessage(db, {
      chat: { id: chatId, type: "supergroup", title: "Retention integration test" },
      message_id: 27000,
      date: nowSeconds,
      text: "High-water trigger",
    }, { skipHistoryJobInvalidationForJobId: deliveredJobId });
    assert.equal(stored.stored, true);

    const count = await db.prepare(
      "SELECT COUNT(*)::integer AS count, MIN(message_id) AS oldest, MAX(message_id) AS newest " +
      "FROM messages WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(Number(count.count), 25000);
    assert.equal(Number(count.oldest), 1);
    assert.equal(Number(count.newest), 27000);
    const expiredReplyMessages = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages " +
      "WHERE chat_id = ? AND message_id IN (1, 2)"
    ).bind(chatId).first();
    assert.equal(Number(expiredReplyMessages.count), 0);
    const retainedInteraction = await db.prepare(
      "SELECT source_message_id::text AS source_message_id, target_message_id::text AS target_message_id " +
      "FROM participant_interaction_events WHERE chat_id = ? AND actor_user_id = ? AND target_user_id = ?"
    ).bind(chatId, interactionActorId, interactionTargetId).first();
    assert.deepEqual(retainedInteraction, {
      source_message_id: "2",
      target_message_id: "1",
    }, "the actual 27,000-message retention operation must not erase text-free reply metadata");

    const jobs = await db.prepare(
      "SELECT id, status, error_code FROM history_analysis_jobs WHERE id IN (?, ?)"
    ).bind(deliveredJobId, activeJobId).all();
    const byId = new Map(jobs.results.map(row => [row.id, row]));
    assert.equal(byId.get(deliveredJobId).status, "sending");
    assert.equal(byId.get(activeJobId).status, "failed");
    assert.equal(byId.get(activeJobId).error_code, "source_history_changed");
    const replyTopicState = await db.prepare(
      "SELECT status FROM memory_topics WHERE id = ?"
    ).bind(replyTopic.id).first();
    assert.equal(replyTopicState.status, "stale");
    const memoryState = await db.prepare(
      "SELECT needs_rebuild FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(memoryState.needs_rebuild, true);

    // The retained reply remains a valid source, but its deleted parent must
    // not be reintroduced from an obsolete topic snapshot during rebuilding.
    await db.prepare(
      "UPDATE chat_memory_state SET last_processed_message_id = 27000, needs_processing = TRUE " +
      "WHERE chat_id = ?"
    ).bind(chatId).run();
    const workerAuthorization = await db.prepare(
      "SELECT chat_id FROM authorized_chats WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.ok(workerAuthorization, "the retention fixture must remain authorized for thematic memory rebuilding");
    let rebuildPrompt = "";
    const memoryModelRunner = async (_env, input) => {
      rebuildPrompt = input.messages.at(-1).content;
      return { choices: [{ message: { content: "Резюме по сохранившемуся ответу." } }] };
    };
    let rebuilt = null;
    for (let attempt = 0; attempt < 30; attempt++) {
      rebuilt = await processChatMemory({ DB: db }, chatId, {
        modelRunner: memoryModelRunner,
      });
      if (!rebuilt.error && !rebuilt.skipped && !rebuilt.deferred &&
          !rebuilt.waiting_for_rebuild && !rebuilt.retry) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(rebuilt && !rebuilt.error && !rebuilt.skipped && !rebuilt.deferred &&
      !rebuilt.waiting_for_rebuild && !rebuilt.retry,
      "the shared MIB processing slot should eventually be released: " + JSON.stringify(rebuilt));
    assert.equal(rebuilt.indexed, 0);
    assert.match(rebuildPrompt, /Тема: Reply context/u);
    assert.match(rebuildPrompt, /\[26999; [^;]+; Миб\] seed/u);
    assert.doesNotMatch(rebuildPrompt, /Parent context/u);
    const rebuiltTopic = await db.prepare(
      "SELECT status, summary FROM memory_topics WHERE chat_id = ? AND id = ?"
    ).bind(chatId, replyTopic.id).first();
    assert.equal(rebuiltTopic.status, "active");
    assert.match(rebuiltTopic.summary, /сохранившемуся ответу/u);
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id IN (?, ?)")
      .bind(9000000000004, 9000000000005).run().catch(() => {});
    await db.close();
  }
});



test("editing a source message invalidates active history analysis snapshots", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000093;
  const userId = 9000000000093;
  const nowSeconds = Math.floor(Date.now() / 1000);
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Edited source test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'edited_source', 'Edited')"
    ).bind(userId).run();
    const original = {
      chat: { id: chatId, type: "supergroup", title: "Edited source test" },
      from: { id: userId, username: "edited_source", first_name: "Edited" },
      message_id: 1001,
      date: nowSeconds - 60,
      text: "Original source text",
    };
    await storeIncomingMessage(db, original);
    await storeIncomingMessage(db, {
      ...original,
      message_id: 1002,
      date: nowSeconds - 30,
      text: "First analysis request",
    });
    await storeIncomingMessage(db, {
      ...original,
      message_id: 1003,
      date: nowSeconds,
      text: "Second analysis request",
    });
    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 1002,
      requesterUserId: userId,
      question: "Analyze the original message",
    });
    jobId = created.id;
    const sending = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 1003,
      requesterUserId: userId,
      question: "Analyze the original message while delivering",
    });
    await db.prepare(
      "UPDATE history_analysis_jobs SET status = 'sending', send_claimed_at = NOW() WHERE id = ?"
    ).bind(sending.id).run();

    const edited = await storeIncomingMessage(db, {
      ...original,
      text: "Corrected source text",
      edit_date: nowSeconds + 1,
    }, true);
    assert.equal(edited.stored, true);
    assert.equal(edited.edited, true);

    const job = await db.prepare(
      "SELECT status, error_code, question FROM history_analysis_jobs WHERE id = ?"
    ).bind(jobId).first();
    assert.equal(job.status, "failed");
    assert.equal(job.error_code, "source_history_changed");
    assert.equal(job.question, "");
    const activeDelivery = await db.prepare(
      "SELECT status, send_claimed_at FROM history_analysis_jobs WHERE id = ?"
    ).bind(sending.id).first();
    assert.equal(activeDelivery.status, "sending");
    assert.ok(activeDelivery.send_claimed_at);

    const artifacts = await db.prepare(
      "SELECT " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_messages WHERE job_id = ?) AS sources, " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_messages WHERE job_id = ? AND message_id = 1001) AS edited_source_refs, " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_notifications WHERE job_id = ?) AS notices, " +
      "(SELECT status FROM history_analysis_job_notifications WHERE job_id = ?) AS notice_status, " +
      "(SELECT text FROM messages WHERE chat_id = ? AND message_id = 1001) AS edited_text, " +
      "(SELECT COUNT(*)::integer FROM history_analysis_job_messages WHERE job_id = ?) AS sending_sources"
    ).bind(jobId, jobId, jobId, jobId, chatId, sending.id).first();
    assert.equal(Number(artifacts.sources), 0);
    assert.equal(Number(artifacts.edited_source_refs), 0);
    assert.equal(Number(artifacts.notices), 1);
    assert.equal(artifacts.notice_status, "pending");
    assert.equal(artifacts.edited_text, "Corrected source text");
    assert.equal(Number(artifacts.sending_sources), 2);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});

test("history report part and durable delivery checkpoint are stored atomically", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000091;
  const jobId = "00000000-0000-4000-8000-000000000091";
  const sent = {
    chat: { id: chatId, type: "supergroup", title: "Durable delivery test" },
    message_id: 901,
    date: Math.floor(Date.now() / 1000),
    text: "Report part one",
  };
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Durable delivery test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO history_analysis_jobs (id, chat_id, request_message_id, question, status, message_count, delivery_part_count, processing_lock_token) " +
      "VALUES (?, ?, 900, '', 'sending', 0, 1, ?)"
    ).bind(jobId, chatId, "durable-delivery-owner").run();
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind("durable-delivery-owner", Date.now() + 300000).run();

    const options = {
      skipHistoryJobInvalidationForJobId: jobId,
      deferRetention: true,
      historyDelivery: { jobId, partIndex: 0, partCount: 1, processingLockToken: "durable-delivery-owner" },
    };
    const first = await storeBotMessage(db, sent, options);
    const retry = await storeBotMessage(db, sent, options);
    assert.equal(first.stored, true);
    assert.equal(retry.duplicate, true);
    assert.equal(first.deliveryCheckpointed, true);

    const stored = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ? AND message_id = 901"
    ).bind(chatId).first();
    const delivery = await db.prepare(
      "SELECT part_index, part_count, telegram_message_id FROM history_analysis_job_deliveries WHERE job_id = ?"
    ).bind(jobId).first();
    assert.equal(Number(stored.count), 1);
    assert.equal(Number(delivery.part_index), 0);
    assert.equal(Number(delivery.part_count), 1);
    assert.equal(Number(delivery.telegram_message_id), 901);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind("durable-delivery-owner").run();
    await db.close();
  }
});


test("post-delivery retention reaches the 25,000-message target even with pending manual memory cursors", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000092;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Forced retention test')"
    ).bind(chatId).run();
    await db.pool.query(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "SELECT $1, n, NULL, 'bot', NOW() - (($2 - n) * INTERVAL '1 second'), 'seed', 'text' " +
      "FROM generate_series(1, 30003) AS n",
      [chatId, 30003],
    );
    await db.prepare(
      "INSERT INTO chat_personality_memory_state (chat_id, last_processed_message_id, needs_processing) " +
      "VALUES (?, NULL, TRUE)"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO chat_memory_state (chat_id, last_processed_message_id, needs_rebuild, needs_processing) " +
      "VALUES (?, NULL, FALSE, TRUE)"
    ).bind(chatId).run();

    const deleted = await enforceMessageRetention(db, chatId, { force: true });
    const count = await db.prepare(
      "SELECT COUNT(*)::integer AS count, MIN(message_id) AS oldest FROM messages WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(deleted, 5003);
    assert.equal(Number(count.count), 25000);
    assert.equal(Number(count.oldest), 5004);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.close();
  }
});

test("dialogue context and full-history snapshots exclude messages received after the request", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000498;
  const userId = 9000000000498;
  let jobId;
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Request boundary test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'request_boundary', 'Boundary')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 1001, ?, 'user', NOW() - INTERVAL '2 minutes', 'Before the request', 'text'), " +
      "(?, 1002, ?, 'user', NOW() - INTERVAL '1 minute', 'The request itself', 'text'), " +
      "(?, 1003, ?, 'user', NOW(), 'Arrived while MIB was busy', 'text')"
    ).bind(chatId, userId, chatId, userId, chatId, userId).run();

    const context = await getRecentDialogueContext(db, chatId, 1002);
    assert.match(context, /Before the request/);
    assert.doesNotMatch(context, /Arrived while MIB was busy/);

    const created = await createHistoryAnalysisJob(db, {
      chatId,
      requestMessageId: 1002,
      requesterUserId: userId,
      question: "Analyze history before this request",
    });
    jobId = created.id;
    const snapshot = await db.prepare(
      "SELECT message_id FROM history_analysis_job_messages WHERE job_id = ? ORDER BY ordinal"
    ).bind(jobId).all();
    assert.deepEqual(snapshot.results.map(row => Number(row.message_id)), [1001]);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});


test("async history delivery persists report text atomically and requires the active Workflow lease", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000098;
  const jobId = "00000000-0000-4000-8000-000000000098";
  const token = "history-delivery-owner";
  const sent = {
    chat: { id: chatId, type: "supergroup", title: "Workflow lease checkpoint test" },
    message_id: 9801,
    date: Math.floor(Date.now() / 1000),
    text: "The delivered MIB report must enter message history",
    reply_to_message: { message_id: 9800 },
  };
  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Workflow lease checkpoint test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO history_analysis_jobs (id, chat_id, request_message_id, question, status, message_count, delivery_part_count, processing_lock_token) " +
      "VALUES (?, ?, 9800, '', 'sending', 0, 2, ?)"
    ).bind(jobId, chatId, token).run();
    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(token, Date.now() + 300000).run();

    const options = {
      persistHistory: true,
      skipHistoryJobInvalidationForJobId: jobId,
      deferRetention: true,
      historyDelivery: { jobId, partIndex: 0, partCount: 2, processingLockToken: token },
    };
    const first = await storeBotMessage(db, sent, options);
    const retry = await storeBotMessage(db, sent, options);
    assert.equal(first.stored, true);
    assert.equal(first.deliveryCheckpointed, true);
    assert.equal(retry.duplicate, true);
    assert.equal(retry.deliveryCheckpointed, true);

    const stored = await db.prepare(
      "SELECT sender_type, text, reply_to_message_id FROM messages WHERE chat_id = ? AND message_id = ?"
    ).bind(chatId, sent.message_id).first();
    assert.equal(stored.sender_type, "bot");
    assert.equal(stored.text, sent.text);
    assert.equal(Number(stored.reply_to_message_id), 9800);

    await db.prepare(
      "UPDATE mib_processing_lock SET lease_until = ? WHERE id = 1 AND token = ?"
    ).bind(Date.now() - 1000, token).run();
    await assert.rejects(
      storeBotMessage(db, { ...sent, message_id: 9802 }, {
        persistHistory: true,
        historyDelivery: { jobId, partIndex: 1, partCount: 2, processingLockToken: token },
      }),
      /lost its global processing lease/,
    );

    const checkpointRows = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM history_analysis_job_deliveries WHERE job_id = ?"
    ).bind(jobId).first();
    const uncommittedMessage = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ? AND message_id = 9802"
    ).bind(chatId).first();
    assert.equal(Number(checkpointRows.count), 1);
    assert.equal(Number(uncommittedMessage.count), 0);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = ?").bind(token).run();
    await db.close();
  }
});
