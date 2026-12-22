import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/control/people.js";
import { createChatAgentTools } from "../src/agent-tools.js";
import { createControlSessionForUser } from "../src/control-auth.js";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { saveControlSession } from "../src/control-session-store.js";
import {
  normalizePeopleChatId,
  normalizePeopleSearch,
  normalizePeopleUserId,
  serializeParticipantDirectory,
  serializeProfileEvidence,
} from "../api/control/people.js";

test("participant directory serializes identifiers as strings and preserves safe profile metadata", () => {
  const result = serializeParticipantDirectory([{
    user_id: "987654321012345678",
    username: "example_user",
    first_name: "Алексей",
    last_name: "Тестовый",
    message_count: "125",
    last_message_at: new Date("2026-12-20T11:30:00.000Z"),
    profile_revision: 4,
    profile_updated_at: new Date("2026-12-20T12:00:00.000Z"),
    has_profile: true,
  }]);

  assert.deepEqual(result, [{
    userId: "987654321012345678",
    username: "example_user",
    firstName: "Алексей",
    lastName: "Тестовый",
    displayName: "Алексей Тестовый",
    messageCount: "125",
    lastMessageAt: "2026-12-20T11:30:00.000Z",
    profileRevision: 4,
    profileUpdatedAt: "2026-12-20T12:00:00.000Z",
    hasProfile: true,
  }]);
});

test("participant directory ignores malformed IDs and normalizes absent profile data", () => {
  const result = serializeParticipantDirectory([
    { user_id: "nope", message_count: "2" },
    { user_id: "12345", username: "@guest", message_count: "bad", has_profile: "true" },
  ]);

  assert.deepEqual(result, [{
    userId: "12345",
    username: "guest",
    firstName: "",
    lastName: "",
    displayName: "@guest",
    messageCount: "0",
    lastMessageAt: null,
    profileRevision: 0,
    profileUpdatedAt: null,
    hasProfile: false,
  }]);
});

test("participants with persistent profiles remain visible after retained messages are removed", () => {
  const result = serializeParticipantDirectory([{
    user_id: "999999",
    username: "longtime_member",
    message_count: "0",
    last_message_at: null,
    profile_revision: 7,
    profile_updated_at: "2026-12-19T12:00:00.000Z",
    has_profile: true,
  }]);

  assert.equal(result.length, 1);
  assert.equal(result[0].messageCount, "0");
  assert.equal(result[0].lastMessageAt, null);
  assert.equal(result[0].hasProfile, true);
  assert.equal(result[0].profileRevision, 7);
});

test("community and participant identifiers are constrained to signed PostgreSQL BIGINT range", () => {
  assert.equal(normalizePeopleChatId("-1001234567890"), "-1001234567890");
  assert.equal(normalizePeopleChatId("123"), null);
  assert.equal(normalizePeopleChatId("-9223372036854775809"), null);
  assert.equal(normalizePeopleUserId("1234567890123456789"), "1234567890123456789");
  assert.equal(normalizePeopleUserId("-123"), null);
  assert.equal(normalizePeopleUserId("9223372036854775808"), null);
});

test("participant search removes control characters and enforces its maximum length", () => {
  assert.equal(normalizePeopleSearch("  @user\nname  "), "user name");
  assert.equal(normalizePeopleSearch("x".repeat(100)), "x".repeat(80));
  assert.equal(normalizePeopleSearch(null), "");
});

test("profile evidence is limited to safe message snippets and stable message IDs", () => {
  const result = serializeProfileEvidence([
    {
      message_id: "555",
      message_date: "2026-12-20T10:00:00.000Z",
      text: "  Пример   сообщения  ",
      sender_type: "user",
      user_id: "123",
      username: "member",
    },
    { message_id: "bad", text: "ignored" },
    {
      message_id: "556",
      message_date: "2026-12-20T10:01:00.000Z",
      text: "Ответ MIB",
      sender_type: "bot",
    },
  ]);

  assert.deepEqual(result["555"], {
    messageId: "555",
    date: "2026-12-20T10:00:00.000Z",
    text: "Пример сообщения",
    authorId: "123",
    authorName: "@member",
    senderType: "user",
  });
  assert.equal(result["556"].authorName, "MIB");
  assert.equal(result.bad, undefined);
  assert.equal(
    result["557"],
    undefined,
  );
});

const TEST_CREATOR_ID = "7000000000000201";
const TEST_BOT_TOKEN = "123456789:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM";
const TEST_HOST = "mib-intelligence.vercel.app";

function apiResponseRecorder() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(body = "") { this.body = String(body); },
  };
}

async function invokePeopleApi(method, { token, chatId, userId, body, origin = `https://${TEST_HOST}` }) {
  const req = {
    method,
    url: `/api/control/people?chatId=${encodeURIComponent(chatId)}&userId=${encodeURIComponent(userId)}`,
    headers: {
      host: TEST_HOST,
      "x-forwarded-host": TEST_HOST,
      "x-forwarded-proto": "https",
      origin,
      cookie: `mib_control_session=${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  };
  const res = apiResponseRecorder();
  await handler(req, res);
  let data = null;
  try { data = JSON.parse(res.body); } catch {}
  return { status: res.statusCode, data, body: res.body, headers: res.headers };
}

test("Creator can correct and remove profile facts with revision history and optimistic concurrency", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const envKeys = ["DATABASE_URL", "TELEGRAM_BOT_TOKEN", "CREATOR_TELEGRAM_ID"];
  const originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const db = createPostgresDatabase({ ...process.env, DB_POOL_MAX: "2" });
  const chatId = "-9000000000921";
  const userId = "9000000000921";
  const messageId = "9000000000921001";
  const session = createControlSessionForUser(TEST_CREATOR_ID, {
    botToken: TEST_BOT_TOKEN,
    creatorId: TEST_CREATOR_ID,
  });

  try {
    process.env.TELEGRAM_BOT_TOKEN = TEST_BOT_TOKEN;
    process.env.CREATOR_TELEGRAM_ID = TEST_CREATOR_ID;
    await initializePostgresDatabase(db);

    await db.prepare("DELETE FROM blocked_users WHERE user_id = ?").bind(userId).run();
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run();
    await db.prepare("INSERT INTO chats (chat_id, chat_type, title) VALUES (?, 'supergroup', 'Profile revision test')")
      .bind(chatId).run();
    await db.prepare(
      "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'supergroup', 'Profile revision test', ?)"
    ).bind(chatId, TEST_CREATOR_ID).run();
    await db.prepare("INSERT INTO users (user_id, username, first_name) VALUES (?, 'revision_member', 'Revision')")
      .bind(userId).run();
    await db.prepare(
      "INSERT INTO messages (chat_id, message_id, user_id, sender_type, message_date, text, content_kind) " +
      "VALUES (?, ?, ?, 'user', NOW() - INTERVAL '1 second', 'Предыдущая реплика участника.', 'text'), " +
      "(?, ?, ?, 'user', NOW(), 'Мне нравятся шахматы и стратегии.', 'text')"
    ).bind(chatId, String(BigInt(messageId) - 1n), userId, chatId, messageId, userId).run();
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
    await db.prepare(
      "INSERT INTO participant_profiles (chat_id, user_id, profile, revision, analyzed_through_message_id) " +
      "VALUES (?, ?, ?::jsonb, 1, ?)"
    ).bind(chatId, userId, JSON.stringify(initialProfile), messageId).run();
    await db.prepare(
      "INSERT INTO participant_profile_revisions " +
      "(chat_id, user_id, revision, profile_snapshot, change_source, change_note) " +
      "VALUES (?, ?, 1, ?::jsonb, 'baseline', 'Тестовая исходная редакция')"
    ).bind(chatId, userId, JSON.stringify(initialProfile)).run();
    await saveControlSession(db, session, TEST_CREATOR_ID, "Profile revision integration test");

    const initial = await invokePeopleApi("GET", { token: session.token, chatId, userId });
    assert.equal(initial.status, 200);
    assert.equal(initial.data.profile.revision, 1);
    assert.equal(initial.data.learning.mode, "manual");
    assert.equal(initial.data.learning.needsProcessing, undefined);
    assert.equal(initial.data.profile.revisionHistory.length, 1);
    const originalFact = initial.data.profile.categories.interests.facts[0];
    assert.equal(originalFact.text, "Любит шахматы");
    assert.match(originalFact.factId, /^[a-f0-9]{24}$/);

    const edited = await invokePeopleApi("PATCH", {
      token: session.token, chatId, userId,
      body: {
        action: "edit_fact",
        chatId, userId,
        category: "interests",
        factId: originalFact.factId,
        expectedRevision: 1,
        replacementText: "Увлекается шахматами и стратегическими играми",
        note: "Уточнил формулировку по контексту переписки",
      },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.data.revision, 2);
    const cursorAfterCreatorEdit = await db.prepare(
      "SELECT analyzed_through_message_id::text AS cursor " +
      "FROM participant_profiles WHERE chat_id = ? AND user_id = ?"
    ).bind(chatId, userId).first();
    assert.equal(cursorAfterCreatorEdit.cursor, messageId,
      "a Creator correction must become effective only after the latest message already present");

    const sameMessageTool = createChatAgentTools({
      db, chatId, currentMessageId: Number(messageId),
    });
    const sameMessageProfile = await sameMessageTool.execute("get_chat_participant_profile", {
      participant: "@revision_member",
    });
    assert.equal(sameMessageProfile.found, true);
    assert.equal(sameMessageProfile.profile_available, false,
      "the current message must not receive a Creator correction made after it existed");

    const nextMessageTool = createChatAgentTools({
      db, chatId, currentMessageId: Number(BigInt(messageId) + 1n),
    });
    const nextMessageProfile = await nextMessageTool.execute("get_chat_participant_profile", {
      participant: "@revision_member",
    });
    assert.equal(nextMessageProfile.profile_available, true,
      "the next message may use the newly corrected durable profile");
    assert.equal(nextMessageProfile.profile_revision, 2);
    assert.match(nextMessageProfile.facts.interests[0].text, /стратегическими играми/u);

    const afterEdit = await invokePeopleApi("GET", { token: session.token, chatId, userId });
    assert.equal(afterEdit.data.profile.revision, 2);
    const correctedFact = afterEdit.data.profile.categories.interests.facts[0];
    assert.equal(correctedFact.text, "Увлекается шахматами и стратегическими играми");
    assert.equal(correctedFact.creatorEdit.note, "Уточнил формулировку по контексту переписки");
    assert.equal(afterEdit.data.profile.revisionHistory[0].source, "creator_edit");
    assert.equal(afterEdit.data.profile.revisionHistory[0].changes[0].before, "Любит шахматы");
    assert.equal(afterEdit.data.profile.revisionHistory[0].changes[0].after, correctedFact.text);

    const stale = await invokePeopleApi("PATCH", {
      token: session.token, chatId, userId,
      body: {
        action: "remove_fact",
        chatId, userId,
        category: "interests",
        factId: correctedFact.factId,
        expectedRevision: 1,
        note: "Устаревшая попытка удаления",
      },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error, "profile_revision_conflict");

    const sensitive = await invokePeopleApi("PATCH", {
      token: session.token, chatId, userId,
      body: {
        action: "edit_fact",
        chatId, userId,
        category: "interests",
        factId: correctedFact.factId,
        expectedRevision: 2,
        replacementText: "У него диагностирован диагноз",
        note: "Проверка чувствительных категорий",
      },
    });
    assert.equal(sensitive.status, 400);

    const csrf = await invokePeopleApi("PATCH", {
      token: session.token, chatId, userId,
      origin: "https://attacker.example",
      body: {
        action: "remove_fact", chatId, userId, category: "interests",
        factId: correctedFact.factId, expectedRevision: 2, note: "CSRF check",
      },
    });
    assert.equal(csrf.status, 403);

    const removed = await invokePeopleApi("PATCH", {
      token: session.token, chatId, userId,
      body: {
        action: "remove_fact",
        chatId, userId,
        category: "interests",
        factId: correctedFact.factId,
        expectedRevision: 2,
        note: "Устаревший вывод больше не нужен",
      },
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.revision, 3);

    const finalProfile = await invokePeopleApi("GET", { token: session.token, chatId, userId });
    assert.equal(finalProfile.data.profile.revision, 3);
    assert.equal(finalProfile.data.profile.hasContent, false);
    assert.equal(finalProfile.data.profile.revisionHistory.length, 3);
    assert.equal(finalProfile.data.profile.revisionHistory[0].source, "creator_edit");
    assert.equal(finalProfile.data.profile.revisionHistory[0].changes[0].action, "removed");

    const audit = await db.prepare(
      "SELECT COUNT(*)::integer AS count FROM control_audit_events " +
      "WHERE actor_telegram_id = ? AND chat_id = ? AND action = 'participant_profile_edited'"
    ).bind(TEST_CREATOR_ID, chatId).first();
    assert.equal(Number(audit.count), 2);
  } finally {
    await db.prepare("DELETE FROM control_sessions WHERE user_id = ?").bind(TEST_CREATOR_ID).run().catch(() => {});
    await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM control_audit_events WHERE chat_id = ? AND action = 'participant_profile_edited'").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
    await db.prepare("DELETE FROM users WHERE user_id = ?").bind(userId).run().catch(() => {});
    await db.close().catch(() => {});
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
});
