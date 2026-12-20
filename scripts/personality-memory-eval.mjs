import assert from "node:assert/strict";
import { createPostgresDatabase, initializePostgresDatabase } from "../src/postgres-db.js";
import { storeIncomingMessage } from "../src/message-memory.js";
import {
  getParticipantProfileContext,
  processChatPersonalityMemory,
} from "../src/personality-memory.js";

const databaseUrl = process.env.DATABASE_URL;
const apiKey = process.env.GEMINI_API_KEY;
if (!databaseUrl) throw new Error("DATABASE_URL is required for the personality-memory evaluation");
if (!apiKey) throw new Error("GEMINI_API_KEY is required for the live Gemini evaluation");

const db = createPostgresDatabase({ DATABASE_URL: databaseUrl, DB_POOL_MAX: "3" });
const suffix = BigInt(Date.now() % 1_000_000_000);
const baseId = 9900000000000n + suffix * 10n;
const chatId = String(-(baseId + 1n));
const userIds = [0n, 1n, 2n, 3n].map(offset => String(baseId + offset + 1n));
const nowSeconds = Math.floor(Date.now() / 1000);

const participants = [
  { username: "eval_p1" },
  { username: "eval_p2" },
  { username: "eval_p3" },
  { username: "eval_p4" },
];

const transcript = [
  [0, "Для кооперативной кампании я обычно сначала выписываю цели, а потом разбиваю их на короткие шаги. Так проще ничего не упустить."],
  [1, "Сегодня я раздражён: после обновления настройки сбросились, и мы потеряли время. На сегодня лучше остановлюсь."],
  [2, "Новичкам советую начать с базовой механики: сначала разберём ресурсы, потом посмотрим, как они влияют на улучшения."],
  [3, "Кто-нибудь может коротко перечислить, что осталось проверить?"],
  [0, "Составил список задач: проверить баланс, сравнить два варианта и выбрать один. Отмечу выполненное после теста."],
  [2, "Если формула непонятна, могу показать её на условных числах. Так обычно легче разобраться."],
  [1, "Ок, спасибо. Завтра ещё раз посмотрю настройки."],
  [0, "Мне нравится разбирать сложную задачу на этапы и заранее записывать договорённости, иначе мы забываем мелочи."],
  [3, "Проверил карту. В одном месте описание не совпадает с фактическим эффектом."],
  [0, "С P3 удобно разбирать механику: он спокойно объясняет новичкам и не торопит, когда люди переспрашивают."],
  [2, "Покажу ещё один пример. Сначала считаем ресурс, затем сравниваем стоимость улучшений. Можно задавать вопросы."],
  [1, "Нашёл настройку, всё исправил. Вчера зря разнервничался из-за обновления."],
  [0, "Я обычно веду заметки после обсуждения, чтобы у каждого была понятная последовательность действий."],
  [2, "Давайте разберём по шагам: вот исходные условия, вот два варианта, а здесь их отличие."],
  [3, "Спасибо, теперь понятно. Проверю исправление на следующем запуске."],
  [0, "На прошлой неделе список шагов помог нам закончить задачу без повторного обсуждения уже решённых вопросов."],
  [1, "Попробовал ещё раз — теперь работает. Можно двигаться дальше."],
  [2, "Если кому ещё нужна помощь с механикой, могу повторить разбор или посмотреть конкретный пример."],
  [0, "Для следующей задачи снова создам чек-лист и после теста отмечу, что действительно сработало."],
  [3, "Я проверил оба варианта и записал различия, чтобы не возвращаться к одному и тому же."],
  [2, "В прошлый раз мы вместе разобрали похожий вопрос. Я сохранил порядок действий и могу показать его ещё раз."],
  [0, "Мне удобнее, когда после разговора остаётся короткий план с ответственными и следующими шагами."],
  [1, "Сейчас всё спокойно: проблема оказалась в одной настройке, а не в самом обновлении."],
  [2, "Если объяснение получилось слишком быстрым, скажите — пройдём тот же пример медленнее."],
];

function profileText(profile) {
  const fields = [
    "self_reported", "interests", "communication_style", "values",
    "observed_behaviors", "personality_traits",
  ];
  return fields.flatMap(field => (profile?.[field] || []).map(item => item.text)).join("\n");
}

function allFacts(profile) {
  return [
    "self_reported", "interests", "communication_style", "values",
    "observed_behaviors", "personality_traits",
  ].flatMap(field => (profile?.[field] || []).map(item => ({ category: field, ...item })));
}

try {
  await initializePostgresDatabase(db);
  await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();

  for (let index = 0; index < transcript.length; index++) {
    const [participantIndex, text] = transcript[index];
    await storeIncomingMessage(db, {
      chat: { id: chatId, type: "supergroup", title: "Synthetic personality evaluation" },
      from: {
        id: userIds[participantIndex],
        username: participants[participantIndex].username,
        first_name: "Participant " + (participantIndex + 1),
      },
      message_id: index + 1,
      date: nowSeconds - 86_400 + (index * 300),
      text,
    });
  }

  const result = await processChatPersonalityMemory(
    { DB: db, GEMINI_API_KEY: apiKey },
    chatId,
    { maxModelCalls: 1 },
  );

  assert.equal(result.processed, transcript.length, "Gemini must process the complete synthetic transcript in one batch");

  const stored = await db.prepare(
    "SELECT user_id::text AS user_id, profile FROM participant_profiles WHERE chat_id = ?"
  ).bind(chatId).all();
  const profileByUser = new Map((stored.results || []).map(row => [String(row.user_id), row.profile]));
  const p1 = profileByUser.get(userIds[0]) || {};
  const p2 = profileByUser.get(userIds[1]) || {};
  const p3 = profileByUser.get(userIds[2]) || {};

  const p1Text = profileText(p1);
  const p3Text = profileText(p3);
  const p2TraitText = (p2.personality_traits || []).map(item => item.text).join("\n");

  assert.match(p1Text, /план|спис|чек.?лист|задач|этап|договорённост/i,
    "P1's repeated planning and checklist behavior should be recognized");
  assert.match(p3Text, /объясн|помога|разбира|новичк|вопрос/i,
    "P3's repeated help and explanation behavior should be recognized");

  assert.doesNotMatch(p2TraitText, /вспыль|агрессив|конфликт|раздражител|несдержан/i,
    "one frustrated message must not become a stable negative personality trait");

  const p3Opinions = Array.isArray(p3.third_party_opinions) ? p3.third_party_opinions : [];
  const p1OpinionAboutP3 = p3Opinions.filter(item =>
    String(item.by_user_id) === userIds[0] &&
    /объясн|помога|спокойн|новичк/i.test(item.text)
  );
  assert.ok(p1OpinionAboutP3.length > 0,
    "P1's opinion about P3 should remain explicitly attributed and separate");
  for (const opinion of p3Opinions) {
    const opinionAuthor = String(opinion.by_user_id);
    assert.ok(userIds.includes(opinionAuthor),
      "a third-party opinion must retain a known author");
    assert.ok(opinion.source_message_ids.every(id =>
      transcript.some(([authorIndex], messageIndex) =>
        userIds[authorIndex] === opinionAuthor && String(messageIndex + 1) === String(id)
      )
    ), "third-party opinions may cite only their attributed author's messages");
  }

  const sourceIdsByUser = new Map(userIds.map((userId, participantIndex) => [
    userId,
    new Set(transcript.flatMap(([authorIndex], messageIndex) =>
      authorIndex === participantIndex ? [String(messageIndex + 1)] : []
    )),
  ]));
  for (const [userId, profile] of profileByUser.entries()) {
    for (const fact of allFacts(profile)) {
      assert.ok(Array.isArray(fact.source_message_ids) && fact.source_message_ids.length > 0,
        "every saved fact must carry evidence");
      assert.ok(fact.source_message_ids.every(id => sourceIdsByUser.get(userId)?.has(String(id))),
        "facts may cite only messages written by their profile owner");
      if (fact.category === "personality_traits" && fact.basis !== "self_reported") {
        assert.ok(new Set(fact.source_message_ids.map(String)).size >= 3,
          "a non-self-reported personality trait requires at least three distinct messages");
      }
    }
  }

  const p3Context = await getParticipantProfileContext(db, chatId, userIds[2]);
  assert.doesNotMatch(p3Context, /С P3 удобно|удобно разбирать/i,
    "the third-party opinion must not leak into P3's factual personal context");

  console.log("LIVE GEMINI PERSONALITY EVALUATION PASSED");
  console.log(JSON.stringify({
    model: "gemini-3.5-flash-lite",
    syntheticMessages: transcript.length,
    participants: participants.length,
    profilesCreated: profileByUser.size,
    p1Profile: p1Text,
    p2StableTraits: p2TraitText,
    p3Profile: p3Text,
    p3ThirdPartyOpinions: p3Opinions.map(item => ({
      by: String(item.by_user_id) === userIds[0] ? "P1" : "other participant",
      text: item.text,
    })),
    assertions: [
      "repeated patterns recognized",
      "single emotional incident not generalized",
      "third-party opinion attributed separately",
      "each fact cites only its author's messages",
      "non-self-reported personality traits have at least three sources",
      "third-party opinion excluded from factual personal context",
    ],
  }, null, 2));
} finally {
  await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run().catch(() => {});
  await db.prepare("DELETE FROM users WHERE user_id = ANY(?::bigint[])").bind(userIds).run().catch(() => {});
  await db.close();
}
