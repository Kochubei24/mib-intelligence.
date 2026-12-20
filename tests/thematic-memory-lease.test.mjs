import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { storeIncomingMessage } from "../src/message-memory.js";
import { processChatMemory } from "../src/thematic-memory.js";

test("thematic memory worker cannot renew its lease after expiry", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const db = createPostgresDatabase({
    DATABASE_URL: process.env.DATABASE_URL,
    DB_POOL_MAX: "2",
  });
  const chatId = -90000000000091;
  const userId = 90000000000091;
  const nowSeconds = Math.floor(Date.now() / 1000);
  let signalEntered;
  let releaseModel;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  const modelGate = new Promise(resolve => { releaseModel = resolve; });

  try {
    await initializePostgresDatabase(db);
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'supergroup', ?, ?)"
    ).bind(chatId, "Memory lease test", userId).run();

    for (let id = 1; id <= 20; id++) {
      await storeIncomingMessage(db, {
        chat: { id: chatId, type: "supergroup", title: "Memory lease test" },
        from: { id: userId, username: "memory_lease_test", first_name: "Lease" },
        message_id: id,
        date: nowSeconds + id,
        text: "A conversational message for the thematic memory lease test " + id,
      });
    }

    const processing = processChatMemory(
      { DB: db, GEMINI_API_KEY: "test-key" },
      chatId,
      {
        modelRunner: async () => {
          signalEntered();
          await modelGate;
          return { choices: [{ message: { content: JSON.stringify({ topics: [] }) } }] };
        },
      },
    );

    await entered;
    await db.prepare(
      "UPDATE chat_memory_state SET processing_until = NOW() - INTERVAL '1 second' WHERE chat_id = ?"
    ).bind(chatId).run();

    releaseModel();
    const result = await processing;
    assert.equal(result.error, true);

    const state = await db.prepare(
      "SELECT last_processed_message_id, needs_processing, processing_token, processing_until " +
      "FROM chat_memory_state WHERE chat_id = ?"
    ).bind(chatId).first();
    assert.equal(state.last_processed_message_id, null);
    assert.equal(state.needs_processing, true);
    assert.equal(state.processing_token, null);
    assert.equal(state.processing_until, null);
  } finally {
    releaseModel();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.close();
  }
});
