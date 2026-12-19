import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { storeIncomingMessage } from "../src/message-memory.js";
import { getRelevantTopicMemory, processChatMemory, processPendingChatMemories } from "../src/thematic-memory.js";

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
        { DB: db, GEMINI_API_KEY: "test-key" },
        chatId,
        { modelRunner: fakeModel },
      );
      assert.equal(overlapping.skipped, "busy");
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
      "INSERT INTO mib_processing_lock (id, token, lease_until) VALUES (1, 'active-request', ?) " +
      "ON CONFLICT(id) DO UPDATE SET token = excluded.token, lease_until = excluded.lease_until"
    ).bind(Date.now() + 60_000).run();
    const skippedWhileBusy = await processChatMemory(
      { DB: db, GEMINI_API_KEY: "test-key" },
      chatId,
      { modelRunner: fakeModel },
    );
    assert.equal(skippedWhileBusy.skipped, "busy");
    const pendingAfterBusy = await db.prepare(
      "SELECT needs_processing FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(pendingAfterBusy.needs_processing, true);
    await db.prepare("DELETE FROM mib_processing_lock WHERE id = 1 AND token = 'active-request'").run();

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

    const indexedBatch = await processPendingChatMemories(
      { DB: db, GEMINI_API_KEY: "test-key" },
      { limit: 3, modelRunner: fakeModel },
    );
    assert.equal(indexedBatch.processed, 1);
    const indexed = indexedBatch.outcomes[0].result;
    assert.equal(indexed.indexed, 20);
    assert.equal(indexed.topics, 1);
    const pendingDuringIndexing = await db.prepare(
      "SELECT needs_processing FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(pendingDuringIndexing.needs_processing, true);
    const drainedLateMessage = await processPendingChatMemories(
      { DB: db, GEMINI_API_KEY: "test-key" },
      { limit: 3, modelRunner: fakeModel },
    );
    assert.equal(drainedLateMessage.processed, 1);
    assert.equal(drainedLateMessage.outcomes[0].result.waiting, 1);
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

    const rebuilt = await processChatMemory(
      { DB: db, GEMINI_API_KEY: "test-key" },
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
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});
