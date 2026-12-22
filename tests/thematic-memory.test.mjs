import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { storeIncomingMessage } from "../src/message-memory.js";
import { getRelevantTopicMemory, processChatMemory, processPendingChatMemories, transcriptFromRows } from "../src/thematic-memory.js";

const databaseUrl = process.env.DATABASE_URL;

test("thematic memory indexes batches, retrieves linked sources, and rebuilds edited topics", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000003;
  const userId = 9000000000003;
  const nowSeconds = Math.floor(Date.now() / 1000);
  let insertedDuringIndexing = false;
  const fakeModel = async (_env, input) => {
    const prompt = input.messages.map(item => item.content).join("\n");
    if (prompt.includes("Новые сообщения:") && !insertedDuringIndexing) {
      insertedDuringIndexing = true;
      await storeIncomingMessage(db, {
        chat: { id: chatId, type: "supergroup", title: "Thematic memory test" },
        from: { id: userId, username: "theme_tester", first_name: "Theme" },
        message_id: 21,
        date: nowSeconds + 21,
        text: "Сообщение появилось уже после снимка фоновой индексации.",
      });
      const overlapping = await processChatMemory(
        { DB: db },
        chatId,
        { modelRunner: fakeModel },
      );
      assert.equal(overlapping.skipped, "busy");
      const pendingDuringOverlap = await db.prepare(
        "SELECT needs_processing FROM chat_memory_state WHERE chat_id = ?"
      ).bind(chatId).first();
      assert.equal(pendingDuringOverlap.needs_processing, true);
    }
    if (prompt.includes("Оставшиеся исходные сообщения")) {
      return { choices: [{ message: { content: "Обновлённое резюме темы: график запуска дирижабля уточнён." } }] };
    }
    return {
      choices: [{
        message: {
          content: JSON.stringify({
            topics: [{
              key: "airship_planning",
              title: "Планирование сообщества",
              summary: "Участники согласовали сроки и распределение задач.",
              message_ids: [1, 2, 3],
            }],
          }),
        },
      }],
    };
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'supergroup', ?, ?) ON CONFLICT(chat_id) DO UPDATE SET chat_type = excluded.chat_type, title = excluded.title, authorized_by = excluded.authorized_by"
    ).bind(chatId, "Thematic memory test", userId).run();
    for (let id = 1; id <= 20; id++) {
      await storeIncomingMessage(db, {
        chat: { id: chatId, type: "supergroup", title: "Thematic memory test" },
        from: { id: userId, username: "theme_tester", first_name: "Theme" },
        message_id: id,
        date: nowSeconds + id,
        text: id <= 3
          ? "Обсуждаем график запуска дирижабля и распределение задач."
          : "Обычное тестовое сообщение без отдельной темы номер " + id,
      });
    }

    await db.prepare(
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, 'active-request', ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(Date.now() + 60_000).run();
    const skippedWhileBusy = await processChatMemory(
      { DB: db },
      chatId,
      { modelRunner: fakeModel },
    );
    assert.equal(skippedWhileBusy.skipped, "busy");
    const pendingAfterBusy = await db.prepare(
      "SELECT needs_processing FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(pendingAfterBusy.needs_processing, true);
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = 'active-request'").run();

    const indexedBatch = await processPendingChatMemories(
      { DB: db },
      { limit: 3, modelRunner: fakeModel },
    );
    assert.equal(indexedBatch.processed, 1);
    const indexed = indexedBatch.outcomes[0];
    assert.equal(indexed.totalIndexed, 20);
    assert.equal(indexed.totalTopics, 1);
    assert.equal(indexed.batchCount, 2);
    assert.equal(indexed.result.waiting, 1);
    const pendingAfterDrain = await db.prepare(
      "SELECT needs_processing FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(pendingAfterDrain.needs_processing, false);
    const duringIndexing = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM messages WHERE chat_id = ? AND message_id = 21"
    ).bind(chatId).first();
    assert.equal(Number(duringIndexing.count), 1);

    let memory = await getRelevantTopicMemory(db, chatId, "Что решили насчёт дирижаблей?");
    assert.match(memory, /Планирование сообщества/);
    assert.match(memory, /message_id=1/);
    assert.match(memory, /график запуска/);

    await storeIncomingMessage(db, {
      chat: { id: chatId, type: "supergroup", title: "Thematic memory test" },
      from: { id: userId, username: "theme_tester", first_name: "Theme" },
      message_id: 1,
      date: nowSeconds + 1,
      edit_date: nowSeconds + 20,
      text: "График запуска дирижабля перенесли на пятницу.",
    }, true);

    const editPending = await db.prepare(
      "SELECT needs_processing, needs_rebuild FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(editPending.needs_processing, false);
    assert.equal(editPending.needs_rebuild, true);

    const rebuilt = await processChatMemory(
      { DB: db },
      chatId,
      { modelRunner: fakeModel },
    );
    assert.equal(rebuilt.indexed, 0);

    const topic = await db.prepare(
      "SELECT summary, status FROM memory_topics WHERE chat_id = ? AND topic_key = ?"
    ).bind(chatId, "airship_planning").first();
    assert.equal(topic.status, "active");
    assert.match(topic.summary, /Обновлённое резюме/);

    const state = await db.prepare(
      "SELECT needs_rebuild, last_processed_message_id FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(state.needs_rebuild, false);
    assert.equal(Number(state.last_processed_message_id), 20);
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});


test("stored messages do not enqueue memory; an explicit update can drain requested communities", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const fixtures = [
    { chatId: -9000000000051, userId: 9000000000051, username: "memory_recovery_a" },
    { chatId: -9000000000052, userId: 9000000000052, username: "memory_recovery_b" },
  ];
  const nowSeconds = Math.floor(Date.now() / 1000);
  const fakeModel = async () => ({
    choices: [{ message: { content: JSON.stringify({ topics: [] }) } }],
  });

  try {
    await initializePostgresDatabase(db);
    for (const fixture of fixtures) {
      await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(fixture.chatId).run();
      await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(fixture.chatId).run();
      await db.prepare("DELETE FROM users WHERE user_id = ?").bind(fixture.userId).run();
      await db.prepare(
        "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'supergroup', ?, ?) ON CONFLICT(chat_id) DO UPDATE SET chat_type = excluded.chat_type, title = excluded.title, authorized_by = excluded.authorized_by"
      ).bind(fixture.chatId, "Memory recovery test", fixture.userId).run();
      for (let id = 1; id <= 20; id++) {
        await storeIncomingMessage(db, {
          chat: { id: fixture.chatId, type: "supergroup", title: "Memory recovery test" },
          from: { id: fixture.userId, username: fixture.username, first_name: "Recovery" },
          message_id: id,
          date: nowSeconds + id,
          text: "Durably stored conversational message " + id,
        });
      }
    }

    for (const fixture of fixtures) {
      const state = await db.prepare(
        "SELECT needs_processing FROM chat_memory_state WHERE chat_id = ?"
      ).bind(fixture.chatId).first();
      assert.equal(state, null,
        "incoming messages must not create an automatic thematic-memory queue");
    }

    const withoutRunner = await processPendingChatMemories({ DB: db }, { limit: 3 });
    assert.equal(withoutRunner.skipped, "manual_runner_required");

    // A Creator-triggered refresh explicitly claims these two communities.
    await db.prepare(
      "INSERT INTO chat_memory_state (chat_id, needs_processing, needs_rebuild) " +
      "VALUES (?, TRUE, FALSE), (?, TRUE, FALSE)"
    ).bind(fixtures[0].chatId, fixtures[1].chatId).run();

    // Simulate a worker lease left behind by an interrupted explicit refresh.
    await db.prepare(
      "UPDATE chat_memory_state SET processing_token = 'abandoned-memory-worker', " +
      "processing_until = NOW() - INTERVAL '1 minute' WHERE chat_id = ?"
    ).bind(fixtures[0].chatId).run();

    const recovered = await processPendingChatMemories(
      { DB: db },
      { limit: 3, modelRunner: fakeModel },
    );
    assert.equal(recovered.processed, 2);
    assert.deepEqual(
      recovered.outcomes.map(item => Number(item.totalIndexed)).sort((a, b) => a - b),
      [20, 20],
    );

    for (const fixture of fixtures) {
      const state = await db.prepare(
        "SELECT needs_processing, last_processed_message_id FROM chat_memory_state WHERE chat_id = ?"
      ).bind(fixture.chatId).first();
      assert.equal(state.needs_processing, false);
      assert.equal(Number(state.last_processed_message_id), 20);
    }
  } finally {
    for (const fixture of fixtures) {
      await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(fixture.chatId).run();
      await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(fixture.chatId).run();
      await db.prepare("DELETE FROM users WHERE user_id = ?").bind(fixture.userId).run();
    }
    await db.close();
  }
});

test("memory workers defer database commits when a MIB request acquires the global slot", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000053;
  const userId = 9000000000053;
  const nowSeconds = Math.floor(Date.now() / 1000);
  let activateRequestLock = true;
  const fakeModel = async () => {
    const inFlight = await db.prepare(
      "SELECT needs_processing FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(inFlight.needs_processing, true);
    if (activateRequestLock) {
      activateRequestLock = false;
      await db.prepare(
        "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, 'memory-write-race', ?) " +
        "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
      ).bind(Date.now() + 60_000).run();
    }
    return { choices: [{ message: { content: JSON.stringify({ topics: [] }) } }] };
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'supergroup', ?, ?) ON CONFLICT(chat_id) DO UPDATE SET chat_type = excluded.chat_type, title = excluded.title, authorized_by = excluded.authorized_by"
    ).bind(chatId, "Memory write race test", userId).run();
    for (let id = 1; id <= 20; id++) {
      await storeIncomingMessage(db, {
        chat: { id: chatId, type: "supergroup", title: "Memory write race test" },
        from: { id: userId, username: "memory_write_race", first_name: "Race" },
        message_id: id,
        date: nowSeconds + id,
        text: "Message for memory snapshot " + id,
      });
    }

    const deferred = await processChatMemory(
      { DB: db },
      chatId,
      { modelRunner: fakeModel },
    );
    assert.equal(deferred.retry, true);
    assert.equal(deferred.deferred, true);
    const deferredState = await db.prepare(
      "SELECT needs_processing, last_processed_message_id FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(deferredState.needs_processing, true);
    assert.equal(deferredState.last_processed_message_id, null);

    await db.prepare(
      "DELETE FROM mib_processing_lock WHERE id = 1 AND token = 'memory-write-race'"
    ).run();
    const recovered = await processPendingChatMemories(
      { DB: db },
      { limit: 2, modelRunner: fakeModel },
    );
    assert.equal(recovered.processed, 1);
    assert.equal(recovered.outcomes[0].totalIndexed, 20);

    const completedState = await db.prepare(
      "SELECT needs_processing, last_processed_message_id FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(completedState.needs_processing, false);
    assert.equal(Number(completedState.last_processed_message_id), 20);
  } finally {
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = 'memory-write-race'").run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});


test("thematic memory recovery enforces one shared model-call budget and preserves stale work", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000064;
  const userId = 9000000000064;
  const nowSeconds = Math.floor(Date.now() / 1000);
  let modelCalls = 0;
  const fakeModel = async (_env, _input, options) => {
    modelCalls++;
    assert.equal(options.provider, undefined);
    return { choices: [{ message: { content: "Восстановленная заметка по источникам." } }] };
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'supergroup', ?, ?) ON CONFLICT(chat_id) DO UPDATE SET chat_type = excluded.chat_type, title = excluded.title, authorized_by = excluded.authorized_by"
    ).bind(chatId, "Memory rebuild budget test", userId).run();
    for (let id = 1; id <= 20; id++) {
      await storeIncomingMessage(db, {
        chat: { id: chatId, type: "supergroup", title: "Memory budget test" },
        from: { id: userId, username: "memory_budget_test", first_name: "Budget" },
        message_id: id,
        date: nowSeconds + id,
        text: "Исходное сообщение для проверки ограничения модели номер " + id,
      });
    }

    for (let index = 1; index <= 3; index++) {
      const topic = await db.prepare(
        "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status) " +
        "VALUES (?, ?, ?, '', 'stale') RETURNING id"
      ).bind(chatId, "stale_topic_" + index, "Устаревшая тема " + index).first();
      await db.prepare(
        "INSERT INTO memory_topic_messages (chat_id, topic_id, message_id, relevance) VALUES (?, ?, ?, 1)"
      ).bind(chatId, topic.id, index).run();
    }
    await db.prepare(
      "INSERT INTO chat_memory_state (chat_id, needs_rebuild, needs_processing) VALUES (?, TRUE, TRUE) " +
      "ON CONFLICT(chat_id) DO UPDATE SET needs_rebuild = TRUE, needs_processing = TRUE"
    ).bind(chatId).run();

    const result = await processChatMemory(
      { DB: db },
      chatId,
      { modelRunner: fakeModel, rebuildLimit: 3, maxModelCalls: 1 },
    );

    assert.equal(result.error, true);
    assert.equal(modelCalls, 1);
    const state = await db.prepare(
      "SELECT needs_rebuild, needs_processing FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(state.needs_rebuild, true);
    assert.equal(state.needs_processing, true);
    const stale = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM memory_topics WHERE chat_id = ? AND status = 'stale'"
    ).bind(chatId).first();
    assert.equal(Number(stale.count), 2);
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});


test("thematic indexing finds and reuses an older relevant topic outside the recent-topic window", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const chatId = -9000000000088;
  const userId = 9000000000088;
  const nowSeconds = Math.floor(Date.now() / 1000);
  let modelCalls = 0;
  const fakeModel = async (_env, input) => {
    modelCalls++;
    const prompt = input.messages.at(-1).content;
    assert.match(prompt, /Недавно активные темы:/u);
    assert.match(prompt, /Ранее созданные темы, релевантные новым сообщениям:/u);
    assert.match(prompt, /airship_planning/u,
      "the old topic key must be included even though it is older than the recent-topic window");
    assert.match(prompt, /Исторический план запуска дирижабля/u);
    return {
      choices: [{
        message: {
          content: JSON.stringify({
            topics: [{
              key: "airship_planning",
              title: "Планирование запуска дирижабля",
              summary: "Срок запуска повторно обсуждён; участники уточнили, что график зависит от технической готовности.",
              message_ids: [1, 2, 3],
            }],
          }),
        },
      }],
    };
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Older topic retrieval test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Older topic retrieval test', ?)"
    ).bind(chatId, userId).run();
    await db.prepare(
      "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status, updated_at) " +
      "VALUES (?, 'airship_planning', 'Планирование запуска дирижабля', " +
      "'Исторический план запуска дирижабля: сроки, техническая готовность и распределение задач.', " +
      "'active', NOW() - INTERVAL '100 days')"
    ).bind(chatId).run();

    for (let index = 1; index <= 25; index++) {
      await db.prepare(
        "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status, updated_at) " +
        "VALUES (?, ?, ?, ?, 'active', NOW() - INTERVAL '1 day' + (? * INTERVAL '1 second'))"
      ).bind(
        chatId,
        "recent_topic_" + index,
        "Недавняя тема " + index,
        "Отдельное недавнее обсуждение номер " + index + " без совпадающих слов.",
        index,
      ).run();
    }

    for (let id = 1; id <= 20; id++) {
      await storeIncomingMessage(db, {
        chat: { id: chatId, type: "supergroup", title: "Older topic retrieval test" },
        from: { id: userId, username: "older_topic_tester", first_name: "Topic" },
        message_id: id,
        date: nowSeconds + id,
        text: id <= 3
          ? "Возвращаемся к запуску дирижабля: нужно уточнить техническую готовность и график."
          : "Тестовая реплика без связи со старыми обсуждениями номер " + id,
      });
    }

    const result = await processChatMemory(
      { DB: db },
      chatId,
      { modelRunner: fakeModel },
    );
    assert.equal(result.indexed, 20);
    assert.equal(result.topics, 1);
    assert.equal(modelCalls, 1);

    const topics = await db.prepare(
      "SELECT topic_key, title, summary FROM memory_topics WHERE chat_id = ? AND topic_key = 'airship_planning'"
    ).bind(chatId).all();
    assert.equal(topics.results.length, 1,
      "the existing old topic must be updated rather than duplicated");
    assert.match(topics.results[0].summary, /технической готовности/u);
    const oldTopicLinks = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM memory_topic_messages AS link " +
      "JOIN memory_topics AS topic ON topic.chat_id = link.chat_id AND topic.id = link.topic_id " +
      "WHERE link.chat_id = ? AND topic.topic_key = 'airship_planning'"
    ).bind(chatId).first();
    assert.equal(Number(oldTopicLinks.count), 3);
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close().catch(() => {});
  }
});


test("thematic rebuild transcript preserves the first and last of 200 sampled sources within its character budget", () => {
  const rows = Array.from({ length: 200 }, (_, index) => ({
    message_id: String(index + 1),
    sender_type: "user",
    message_date: new Date(Date.UTC(2026, 0, 1, 0, index)),
    username: "timeline_member",
    first_name: "Timeline",
    text: "Исходное длинное сообщение номер " + (index + 1) + ". " + "Текст обсуждения. ".repeat(55),
    reply_text: "Контекст ответа. ".repeat(35),
  }));

  const transcript = transcriptFromRows(rows);
  const sourceIds = [...transcript.matchAll(/^\[(\d+);/gmu)].map(match => match[1]);

  assert.ok(transcript.length <= 50_000);
  assert.equal(sourceIds.length, 200,
    "the shared character budget must not silently discard the tail of the timeline");
  assert.equal(sourceIds[0], "1");
  assert.equal(sourceIds.at(-1), "200");
  assert.ok(transcript.includes("2026-01-01 00:00"));
  assert.ok(transcript.includes("2026-01-01 03:19"));
  assert.ok(transcript.includes("Исходное длинное сообщение номер 1."));
  assert.ok(transcript.includes("Исходное длинное сообщение номер 200."));
});


test("thematic rebuild sends a balanced 200-message sample from the entire source timeline", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const chatId = -9000000000098;
  const userId = 9000000000098;
  let capturedPrompt = "";
  let modelCalls = 0;
  const fakeModel = async (_env, input) => {
    modelCalls++;
    capturedPrompt = input.messages.at(-1).content;
    return {
      choices: [{ message: { content: "Резюме, проверенное по всей временной шкале." } }],
    };
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Topic timeline sample test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Topic timeline sample test', ?)"
    ).bind(chatId, userId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'timeline_member', 'Timeline')"
    ).bind(userId).run();

    await db.pool.query(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "SELECT $1, n, $2, 'user', TIMESTAMPTZ '2026-01-01 00:00:00+00' + (n * INTERVAL '1 minute'), " +
      "repeat('Длинный фрагмент обсуждения. ', 35) || ' Источник ' || n, 'text' " +
      "FROM generate_series(1, 400) AS n",
      [chatId, userId],
    );

    const topic = await db.prepare(
      "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status) " +
      "VALUES (?, 'long_running_topic', 'Долгая тема', 'Старое резюме', 'stale') RETURNING id"
    ).bind(chatId).first();
    await db.prepare(
      "INSERT INTO memory_topic_messages (chat_id, topic_id, message_id, relevance) " +
      "SELECT ?, ?, n, 1 FROM generate_series(1, 400) AS n"
    ).bind(chatId, topic.id).run();
    await db.prepare(
      "INSERT INTO chat_memory_state (chat_id, last_processed_message_id, needs_rebuild, needs_processing) " +
      "VALUES (?, 400, TRUE, TRUE)"
    ).bind(chatId).run();

    const result = await processChatMemory({ DB: db }, chatId, { modelRunner: fakeModel });
    const sourceIds = [...capturedPrompt.matchAll(/^\[(\d+);/gmu)].map(match => Number(match[1]));

    assert.equal(modelCalls, 1);
    assert.equal(result.indexed, 0);
    assert.equal(sourceIds.length, 200);
    assert.equal(sourceIds[0], 1);
    assert.equal(sourceIds.at(-1), 399,
      "NTILE sampling should represent both the earliest and latest source buckets");
    assert.ok(sourceIds.every((id, index) => index === 0 || id > sourceIds[index - 1]));
    assert.ok(capturedPrompt.length <= 50_000 + 100,
      "the prompt's transcript segment is bounded without dropping sampled timeline rows");

    const updatedTopic = await db.prepare(
      "SELECT summary, status FROM memory_topics WHERE chat_id = ? AND id = ?"
    ).bind(chatId, topic.id).first();
    assert.equal(updatedTopic.status, "active");
    assert.match(updatedTopic.summary, /всей временной шкале/u);
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close().catch(() => {});
  }
});


test("topic retrieval includes the matching middle source alongside earliest and latest context", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000099;
  const userId = 9000000000099;

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Topic matched source retrieval test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'matched_source_member', 'Matched')"
    ).bind(userId).run();
    await db.pool.query(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "SELECT $1, n, $2, 'user', TIMESTAMPTZ '2026-02-01 00:00:00+00' + (n * INTERVAL '1 minute'), " +
      "CASE WHEN n = 15 THEN 'Обсудили: запуск дирижабля перенесён на пятницу из-за погоды.' " +
      "ELSE 'Общее обсуждение без деталей, сообщение номер ' || n END, 'text' " +
      "FROM generate_series(1, 30) AS n",
      [chatId, userId],
    );
    const topic = await db.prepare(
      "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status) " +
      "VALUES (?, 'logistics_topic', 'Обсуждение логистики', 'Участники обсуждали разные организационные вопросы.', 'active') " +
      "RETURNING id"
    ).bind(chatId).first();
    await db.prepare(
      "INSERT INTO memory_topic_messages (chat_id, topic_id, message_id, relevance) " +
      "SELECT ?, ?, n, 1 FROM generate_series(1, 30) AS n"
    ).bind(chatId, topic.id).run();

    const memory = await getRelevantTopicMemory(db, chatId, "Что решили про дирижабль в пятницу?");
    assert.match(memory, /Обсуждение логистики/u);
    assert.match(memory, /message_id=15/u,
      "the exact middle source that matched the question must be included in the returned context");
    assert.match(memory, /перенесён на пятницу/u);
    assert.match(memory, /message_id=1/u);
    assert.match(memory, /message_id=30/u);
  } finally {
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close().catch(() => {});
  }
});


test("thematic indexing matches an older topic through source messages when its summary lacks the new terms", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
  const chatId = -9000000000100;
  const userId = 9000000000100;
  let capturedPrompt = "";
  const fakeModel = async (_env, input) => {
    capturedPrompt = input.messages.at(-1).content;
    return {
      choices: [{
        message: {
          content: JSON.stringify({
            topics: [{
              key: "airship_planning",
              title: "Планирование запуска",
              summary: "Позднее обсуждение продолжило старую тему.",
              message_ids: [101, 102, 103],
            }],
          }),
        },
      }],
    };
  };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Older source match test')"
    ).bind(chatId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', 'Older source match test', ?)"
    ).bind(chatId, userId).run();
    await db.prepare(
      "INSERT INTO users (user_id, username, first_name) VALUES (?, 'source_match_member', 'Source')"
    ).bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, 1, ?, 'user', TIMESTAMPTZ '2026-01-01 00:00:00+00', " +
      "'В архивном обсуждении участники согласовали запуск дирижабля в пятницу.', 'text')"
    ).bind(chatId, userId).run();
    const oldTopic = await db.prepare(
      "INSERT INTO memory_topics (chat_id, topic_key, title, summary, status, updated_at) " +
      "VALUES (?, 'airship_planning', 'Старое организационное обсуждение', " +
      "'Архивная заметка без подробностей и ключевых терминов.', 'active', NOW() - INTERVAL '100 days') " +
      "RETURNING id"
    ).bind(chatId).first();
    await db.prepare(
      "INSERT INTO memory_topic_messages (chat_id, topic_id, message_id, relevance) VALUES (?, ?, 1, 1)"
    ).bind(chatId, oldTopic.id).run();

    await db.pool.query(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "SELECT $1, 100 + n, $2, 'user', TIMESTAMPTZ '2026-12-01 00:00:00+00' + (n * INTERVAL '1 minute'), " +
      "CASE WHEN n = 20 THEN 'Возвращаемся к запуску дирижабля и обсуждаем пятницу.' " +
      "ELSE 'Обычное сообщение из длинного обсуждения без специальных терминов. ' || " +
      "repeat('Нейтральный текст новой части разговора. ', 18) || n END, 'text' " +
      "FROM generate_series(1, 20) AS n",
      [chatId, userId],
    );
    await db.prepare(
      "INSERT INTO chat_memory_state (chat_id, last_processed_message_id, needs_processing) " +
      "VALUES (?, 1, TRUE)"
    ).bind(chatId).run();

    const result = await processChatMemory({ DB: db }, chatId, { modelRunner: fakeModel });
    assert.equal(result.indexed, 20);
    assert.match(capturedPrompt, /airship_planning/u);
    assert.match(capturedPrompt, /Старое организационное обсуждение/u);
    assert.match(capturedPrompt, /Архивная заметка без подробностей/u);
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close().catch(() => {});
  }
});
