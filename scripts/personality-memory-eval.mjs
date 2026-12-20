import assert from "node:assert/strict";
import { extractModelText, runChatModel } from "../src/ai-runtime.js";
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
const edgeChatId = String(-(baseId + 101n));
const edgeUserIds = [10n, 11n, 12n].map(offset => String(baseId + offset + 1n));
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

  assert.match(p1Text, /план|спис|чек.?лист|задач|этап|договорённост|разбиват|коротк.{0,24}шаг|заметк/i,
    "P1's repeated planning, step breakdown, and note-taking behavior should be recognized");
  assert.match(p3Text, /объясн|помога|разбира|новичк|вопрос|пример|механик/i,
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


  // A second independent synthetic chat exercises sarcasm, an explicitly
  // changed habit, and context-dependent communication style. The prior
  // P1 profile is seeded from its own older synthetic evidence so Gemini must
  // reconcile a real profile update, not merely summarize one transcript.
  const edgeParticipants = [
    { username: "edge_p1" },
    { username: "edge_p2" },
    { username: "edge_p3" },
  ];
  const priorTranscript = [
    [0, "Я обычно подробно планирую задачи и заранее составляю чек-листы."],
    [1, "Проверил настройки перед началом."],
    [2, "В срочной ситуации лучше сначала проверить условия."],
    [0, "Составил подробный список шагов и отметил порядок выполнения."],
    [1, "Спасибо, сейчас сверю результат."],
    [2, "Для новичков могу отдельно объяснить механику."],
    [0, "Мне удобнее согласовывать каждый этап заранее и следовать плану."],
    [1, "Похоже, исправление сработало."],
    [2, "В обычном обсуждении можно спокойно разобрать детали."],
    [0, "Перед новой задачей снова подготовил полный чек-лист."],
    [1, "Записал короткий итог проверки."],
    [2, "В матче отвечаю коротко, чтобы не задерживать команду."],
    [0, "Сначала расписываю задачу на шаги, затем отмечаю прогресс."],
    [1, "Проверю ещё один вариант."],
    [2, "Если вопрос не срочный, я объясняю подробно и с примерами."],
    [0, "Обычно предпочитаю заранее определить последовательность действий."],
    [1, "Теперь всё работает."],
    [2, "Короткие команды удобны именно во время срочного действия."],
    [0, "Подробный план помогает мне ничего не забыть."],
    [1, "На этом проверку можно закончить."],
  ];
  const edgeTranscript = [
    [0, "Раньше я составлял подробные планы и чек-листы, но последние три месяца почти не делаю этого."],
    [1, "Ну просто прекрасное обновление: снова всё сломалось в самый неподходящий момент. Мечта!"],
    [2, "Когда речь о срочном игровом действии, я пишу очень коротко: сначала проверка, затем перезапуск."],
    [0, "Сейчас записываю только главную цель, а конкретные шаги выбираю по обстоятельствам."],
    [1, "Да-да, обожаю проверять одно и то же по третьему кругу 🙃"],
    [2, "А если новичок просит объяснить механику, я обычно расписываю шаги и привожу примеры."],
    [0, "Уже несколько месяцев предпочитаю начинать без подробного плана и корректировать действия по ходу."],
    [1, "Сарказм, конечно: ситуация неприятная, но я уже спокойно разбираюсь и не хочу делать выводы о людях из-за одного сбоя."],
    [2, "В быстрых игровых ситуациях длинные сообщения мешают, поэтому отвечаю коротко."],
    [0, "Вчера снова отказался от заранее расписанного списка: было удобнее реагировать на ситуацию."],
    [1, "Наконец-то всё заработало. Вчерашние реплики были про сбой, а не про мой обычный стиль общения."],
    [2, "В спокойном обсуждении мне нравится развернуто объяснять причины и отвечать на дополнительные вопросы."],
    [0, "Мне нравится оставлять пространство для импровизации; фиксирую только важные договорённости."],
    [1, "Когда я пишу «великолепно» в такой ситуации, это ирония, а не похвала."],
    [2, "Если вопрос срочный, отвечаю списком из пары действий."],
    [0, "Для текущих задач подробные чек-листы мне уже не подходят, хотя раньше я ими пользовался."],
    [1, "В этой ситуации я был раздражён, но это не значит, что я постоянно раздражаюсь."],
    [2, "Если времени достаточно, могу подробно сравнить варианты и объяснить, почему один лучше."],
    [0, "Последние месяцы такой гибкий способ помогает быстрее адаптироваться."],
    [1, "Сейчас всё нормально, спасибо за помощь."],
    [2, "Вчера в обычном разговоре я написал длинное объяснение, хотя в матче отвечал двумя словами."],
    [0, "Сейчас мой обычный подход — цель плюс корректировка по ходу, а не детальный план."],
    [1, "В следующий раз просто проверю настройки и пойду дальше."],
    [2, "Получается, стиль зависит от задачи: коротко в срочной ситуации, подробно в разборе."],
  ];
  await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(edgeChatId).run();

  for (let index = 0; index < priorTranscript.length; index++) {
    const [participantIndex, messageText] = priorTranscript[index];
    await storeIncomingMessage(db, {
      chat: { id: edgeChatId, type: "supergroup", title: "Synthetic personality edge-case evaluation" },
      from: {
        id: edgeUserIds[participantIndex],
        username: edgeParticipants[participantIndex].username,
        first_name: "Edge participant " + (participantIndex + 1),
      },
      message_id: index + 1,
      date: nowSeconds - 172_800 + index * 60,
      text: messageText,
    });
  }

  await db.prepare(
    "UPDATE chat_personality_memory_state SET last_processed_message_id = 20, " +
    "needs_processing = FALSE, next_attempt_at = NOW() - INTERVAL '1 minute', updated_at = NOW() " +
    "WHERE chat_id = ?"
  ).bind(edgeChatId).run();

  const priorTraitText = "Заранее планирует задачи и предпочитает подробные чек-листы";
  const priorProfile = {
    self_reported: [],
    interests: [],
    communication_style: [],
    values: [],
    observed_behaviors: [],
    personality_traits: [{
      text: priorTraitText,
      confidence: "high",
      basis: "repeated_pattern",
      source_message_ids: ["1", "4", "7"],
    }],
    third_party_opinions: [],
  };
  await db.prepare(
    "INSERT INTO participant_profiles " +
    "(chat_id, user_id, profile, analyzed_through_message_id, created_at, updated_at) " +
    "VALUES (?, ?, ?::jsonb, 20, NOW(), NOW())"
  ).bind(edgeChatId, edgeUserIds[0], JSON.stringify(priorProfile)).run();

  for (let index = 0; index < edgeTranscript.length; index++) {
    const [participantIndex, messageText] = edgeTranscript[index];
    await storeIncomingMessage(db, {
      chat: { id: edgeChatId, type: "supergroup", title: "Synthetic personality edge-case evaluation" },
      from: {
        id: edgeUserIds[participantIndex],
        username: edgeParticipants[participantIndex].username,
        first_name: "Edge participant " + (participantIndex + 1),
      },
      message_id: index + 21,
      date: nowSeconds - 7200 + index * 30,
      text: messageText,
    });
  }

  const edgeResult = await processChatPersonalityMemory(
    { DB: db, GEMINI_API_KEY: apiKey },
    edgeChatId,
    {
      maxModelCalls: 1,
      modelRunner: async (modelEnv, input, options) => {
        const payload = JSON.parse(input.messages.at(-1).content);
        console.log("EDGE P3 INPUT MESSAGES", JSON.stringify(
          payload.messages.filter(message => message.author === "P3"),
          null,
          2,
        ));
        const response = await runChatModel(modelEnv, input, options);
        console.log("EDGE GEMINI RAW RESPONSE", extractModelText(response));
        return response;
      },
    },
  );
  assert.equal(edgeResult.processed, edgeTranscript.length,
    "Gemini must process the complete edge-case batch in one model call");

  const edgeStored = await db.prepare(
    "SELECT user_id::text AS user_id, profile FROM participant_profiles WHERE chat_id = ?"
  ).bind(edgeChatId).all();
  const edgeProfiles = new Map((edgeStored.results || []).map(row => [String(row.user_id), row.profile]));
  const edgeP1 = edgeProfiles.get(edgeUserIds[0]) || {};
  const edgeP2 = edgeProfiles.get(edgeUserIds[1]) || {};
  const edgeP3 = edgeProfiles.get(edgeUserIds[2]) || {};
  const edgeP1Traits = edgeP1.personality_traits || [];
  const edgeP1Text = profileText(edgeP1);
  const edgeP2Traits = (edgeP2.personality_traits || [])
    .filter(item => item.basis !== "self_reported")
    .map(item => item.text).join("\n");
  const edgeP3Style = [
    ...(edgeP3.communication_style || []),
    ...(edgeP3.self_reported || []),
    ...(edgeP3.observed_behaviors || []),
  ].map(item => item.text).join("\n");

  // Print the full stored profile before assertions so a future model
  // classification mismatch is diagnosable from CI logs, even on failure.
  console.log("EDGE P3 FULL PROFILE", JSON.stringify(edgeP3, null, 2));

  assert.ok(!edgeP1Traits.some(item => item.text === priorTraitText),
    "a clearly changed habit must remove the obsolete stable-planning trait");
  assert.match(edgeP1Text, /импровиз|гибк|по ситуации|по ходу/i,
    "the profile should reflect the participant's newer flexible working habit");
  assert.doesNotMatch(edgeP2Traits, /вспыль|агрессив|раздражител|пессим|цинич|конфликт|несдержан/i,
    "sarcastic complaints about one incident must not become a stable negative trait");
  assert.match(edgeP3Style, /коротк|кратк|лаконич/i,
    "the profile should retain concise communication in urgent situations");
  assert.match(edgeP3Style, /подробн|развернут|с примерами/i,
    "the profile should retain detailed explanations in calm discussions");
  assert.match(edgeP3Style, /срочн|спокойн|ситуац|контекст|задач|разбор/i,
    "the profile should qualify communication style by context rather than generalize one side");

  const edgeSourceIdsByUser = new Map(edgeUserIds.map((userId, participantIndex) => [
    userId,
    new Set([
      ...priorTranscript.flatMap(([authorIndex], messageIndex) =>
        authorIndex === participantIndex ? [String(messageIndex + 1)] : []
      ),
      ...edgeTranscript.flatMap(([authorIndex], messageIndex) =>
        authorIndex === participantIndex ? [String(messageIndex + 21)] : []
      ),
    ]),
  ]));
  for (const [userId, profile] of edgeProfiles.entries()) {
    for (const fact of allFacts(profile)) {
      assert.ok(Array.isArray(fact.source_message_ids) && fact.source_message_ids.length > 0,
        "every edge-case profile fact must carry evidence");
      assert.ok(fact.source_message_ids.every(id =>
        edgeSourceIdsByUser.get(userId)?.has(String(id))
      ), "edge-case facts must cite only messages written by their profile owner");
    }
  }

  console.log("LIVE GEMINI EDGE-CASE PERSONALITY EVALUATION PASSED");
  console.log(JSON.stringify({
    syntheticMessages: priorTranscript.length + edgeTranscript.length,
    newMessagesAnalyzed: edgeTranscript.length,
    participants: edgeParticipants.length,
    obsoleteP1TraitRemoved: !edgeP1Traits.some(item => item.text === priorTraitText),
    p1CurrentProfile: edgeP1Text,
    p2NonSelfReportedTraits: edgeP2Traits,
    p3ContextualCommunicationEvidence: edgeP3Style,
    p3StoredCategories: Object.fromEntries([
      "self_reported", "communication_style", "observed_behaviors", "personality_traits",
    ].map(category => [category, edgeP3[category] || []])),
    assertions: [
      "new behavior supersedes an obsolete stable-trait claim",
      "irony and sarcasm are not generalized into negative traits",
      "context-dependent concise and detailed communication are both preserved",
      "edge-case facts cite only messages written by their profile owner",
    ],
  }, null, 2));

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
  await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(chatId, edgeChatId).run().catch(() => {});
  await db.prepare("DELETE FROM users WHERE user_id = ANY(?::bigint[])")
    .bind([...userIds, ...edgeUserIds]).run().catch(() => {});
  await db.close();
}
