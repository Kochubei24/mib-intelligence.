import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { storeIncomingMessage } from "../src/message-memory.js";
import { processChatMemory } from "../src/thematic-memory.js";
import { processChatPersonalityMemory } from "../src/personality-memory.js";

const databaseUrl = process.env.DATABASE_URL;

test("daily learning honours the frozen message ID and processes small final batches", {
  skip: !databaseUrl,
}, async () => {
  const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "2" });
  const chatId = -9000000000101;
  const userId = 9000000000101;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const calls = { personality: 0, thematic: 0 };

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) " +
      "VALUES (?, 'supergroup', ?, ?) ON CONFLICT(chat_id) DO UPDATE SET " +
      "chat_type = excluded.chat_type, title = excluded.title, authorized_by = excluded.authorized_by"
    ).bind(chatId, "Daily learning cut-off test", userId).run();

    for (let id = 1; id <= 5; id++) {
      await storeIncomingMessage(db, {
        chat: { id: chatId, type: "supergroup", title: "Daily learning cut-off test" },
        from: { id: userId, username: "daily_learning_tester", first_name: "Daily" },
        message_id: id,
        date: nowSeconds + id,
        text: "Сообщение для ежедневного анализа номер " + id,
      });
    }

    const profileResult = await processChatPersonalityMemory(
      { DB: db, GEMINI_API_KEY: "test-key" },
      chatId,
      {
        scheduledLearning: true,
        snapshotMessageId: 3,
        modelRunner: async (_env, input) => {
          calls.personality++;
          const transcript = input.messages.map(item => String(item.content || "")).join("\n");
          assert.match(transcript, /Сообщение для ежедневного анализа номер 1/);
          assert.match(transcript, /Сообщение для ежедневного анализа номер 3/);
          assert.doesNotMatch(transcript, /номер 4|номер 5/);
          return {
            choices: [{
              message: {
                content: JSON.stringify({ profiles: [], third_party_opinions: [] }),
              },
            }],
          };
        },
      },
    );
    assert.equal(profileResult.processed, 3);
    assert.equal(calls.personality, 1);

    const thematicResult = await processChatMemory(
      { DB: db, GEMINI_API_KEY: "test-key" },
      chatId,
      {
        snapshotMessageId: 3,
        allowPartialBatch: true,
        deferRebuild: true,
        maxModelCalls: 1,
        modelRunner: async (_env, input) => {
          calls.thematic++;
          const transcript = input.messages.map(item => String(item.content || "")).join("\n");
          assert.match(transcript, /Сообщение для ежедневного анализа номер 1/);
          assert.match(transcript, /Сообщение для ежедневного анализа номер 3/);
          assert.doesNotMatch(transcript, /номер 4|номер 5/);
          return {
            choices: [{ message: { content: JSON.stringify({ topics: [] }) } }],
          };
        },
      },
    );
    assert.equal(thematicResult.indexed, 3);
    assert.equal(calls.thematic, 1);

    const profileState = await db.prepare(
      "SELECT last_processed_message_id, needs_processing " +
      "FROM chat_personality_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    const thematicState = await db.prepare(
      "SELECT last_processed_message_id, needs_processing " +
      "FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();

    assert.equal(Number(profileState.last_processed_message_id), 3);
    assert.equal(Number(thematicState.last_processed_message_id), 3);
    assert.equal(profileState.needs_processing, true,
      "messages newer than the daily snapshot must remain pending for tomorrow");
    assert.equal(thematicState.needs_processing, true,
      "topical messages newer than the daily snapshot must remain pending for tomorrow");
  } finally {
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});
