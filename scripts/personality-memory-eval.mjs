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
const edgeChatId = String(-(baseId + 101n));
const edgeUserIds = [10n, 11n, 12n, 13n].map(offset => String(baseId + offset + 1n));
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
  [2, "Я регулярно помогаю новичкам освоить механику: обычно объясняю с базовых ресурсов и разбираю всё по шагам."],
  [3, "Кто-нибудь может коротко перечислить, что осталось проверить?"],
  [0, "Составил список задач: проверить баланс, сравнить два варианта и выбрать один. Отмечу выполненное после теста."],
  [2, "Я люблю разбирать сложные формулы на условных числах: так людям проще понять механику."],
  [1, "Ок, спасибо. Завтра ещё раз посмотрю настройки."],
  [0, "Мне нравится разбирать сложную задачу на этапы и заранее записывать договорённости, иначе мы забываем мелочи."],
  [3, "Проверил карту. В одном месте описание не совпадает с фактическим эффектом."],
  [0, "С P3 удобно разбирать механику: он спокойно объясняет новичкам и не торопит, когда люди переспрашивают."],
  [2, "Когда кто-то не понимает формулу, я показываю ещё один пример и отвечаю на дополнительные вопросы."],
  [1, "Нашёл настройку, всё исправил. Вчера зря разнервничался из-за обновления."],
  [0, "Я обычно веду заметки после обсуждения, чтобы у каждого была понятная последовательность действий."],
  [2, "Я обычно объясняю механику по шагам: исходные условия, возможные варианты и их различия."],
  [3, "Спасибо, теперь понятно. Проверю исправление на следующем запуске."],
  [0, "На прошлой неделе список шагов помог нам закончить задачу без повторного обсуждения уже решённых вопросов."],
  [1, "Попробовал ещё раз — теперь работает. Можно двигаться дальше."],
  [2, "Я часто помогаю с механикой: могу повторить разбор или вместе посмотреть конкретный пример."],
  [0, "Для следующей задачи снова создам чек-лист и после теста отмечу, что действительно сработало."],
  [3, "Я проверил оба варианта и записал различия, чтобы не возвращаться к одному и тому же."],
  [2, "Когда помогаю разбирать похожий вопрос, я сохраняю порядок действий, чтобы потом объяснить его другим."],
  [0, "Мне удобнее, когда после разговора остаётся короткий план с ответственными и следующими шагами."],
  [1, "Сейчас всё спокойно: проблема оказалась в одной настройке, а не в самом обновлении."],
  [2, "Если человек не понял объяснение с первого раза, я спокойно прохожу тот же пример медленнее."],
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

async function runLiveProfileBatch(chatId, expectedMessages, label, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await processChatPersonalityMemory(
      { DB: db, GEMINI_API_KEY: apiKey },
      chatId,
      { maxModelCalls: 1 },
    );
    if (result.processed === expectedMessages) return result;
    if (!result.error || attempt === maxAttempts) {
      throw new Error(
        label + " did not complete: " + JSON.stringify({
          attempt,
          expectedMessages,
          result,
        }),
      );
    }

    console.warn(
      "[personality-eval] Transient processing failure; retrying synthetic batch",
      JSON.stringify({ label, attempt }),
    );
    await db.prepare(
      "UPDATE chat_personality_memory_state SET next_attempt_at = NOW() - INTERVAL '1 second', " +
      "needs_processing = TRUE, updated_at = NOW() WHERE chat_id = ?"
    ).bind(chatId).run();
    await new Promise(resolve => setTimeout(resolve, attempt * 1000));
  }
  throw new Error(label + " exhausted its bounded retry loop");
}

try {
  await initializePostgresDatabase(db);
  await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(chatId).run();
  await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(chatId).run();
  await db.prepare(
    "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'supergroup', ?, ?)"
  ).bind(chatId, "Synthetic personality evaluation", userIds[0]).run();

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

  const result = await runLiveProfileBatch(
    chatId,
    transcript.length,
    "initial synthetic profile batch",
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

  console.log("INITIAL LIVE P3 PROFILE", JSON.stringify(p3));
  console.log("INITIAL LIVE P3 PROFILE TEXT", p3Text);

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
      if (fact.category === "personality_traits") {
        assert.equal(fact.basis, "repeated_pattern",
          "personality_traits may contain only repeated-pattern interpretations");
        assert.ok(new Set(fact.source_message_ids.map(String)).size >= 3,
          "a personality trait requires at least three distinct messages");
      }
      if (fact.category === "observed_behaviors") {
        assert.ok(["observed_behavior", "repeated_pattern"].includes(fact.basis),
          "observed behaviors must carry observational provenance");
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
    { username: "edge_p4" },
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
    [0, "Сейчас я прямо описываю свой подход так: фиксирую главную цель, а шаги выбираю гибко по обстоятельствам; подробный чек-лист мне больше не подходит."],
    [0, "Я больше не составляю подробные чек-листы заранее: это мой прежний подход, который перестал отражать то, как я работаю сейчас."],
    [0, "Когда говорю о своём нынешнем стиле, я имею в виду цель и гибкую корректировку шагов, а не предварительное подробное планирование."],
    [1, "В следующий раз просто проверю настройки и пойду дальше."],
    [2, "Получается, стиль зависит от задачи: коротко в срочной ситуации, подробно в разборе."],
    [3, "Я почти никогда не планирую задачи и не распределяю обязанности — предпочитаю, чтобы это делали другие."],
    [3, "Для новой задачи я расписал три этапа и назначил ответственных за проверки."],
    [3, "После обсуждения зафиксировал договорённости, сроки и порядок действий."],
    [3, "В следующей задаче снова распределил роли и составил список зависимостей."],
    [3, "Я обычно говорю, что не занимаюсь организацией, но сегодня опять собрал статусы и напомнил каждому о его части."],
    [3, "Это уже третий раз за последние недели: распределил задачи, проверил статусы и собрал общий результат."],
  ];
  await db.prepare("DELETE FROM authorized_chats WHERE chat_id = ?").bind(edgeChatId).run();
  await db.prepare("DELETE FROM chats WHERE chat_id = ?").bind(edgeChatId).run();
  await db.prepare(
    "INSERT INTO authorized_chats (chat_id, chat_type, title, authorized_by) VALUES (?, 'supergroup', ?, ?)"
  ).bind(edgeChatId, "Synthetic personality edge-case evaluation", edgeUserIds[0]).run();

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
  const priorSelfReportText = "Предпочитает заранее подробно планировать задачи и составлять чек-листы";
  const priorProfile = {
    self_reported: [{
      text: priorSelfReportText,
      confidence: "high",
      basis: "self_reported",
      source_message_ids: ["1", "7", "16", "19"],
    }],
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

  const edgeStartMessageId = priorTranscript.length + 1;
  for (let index = 0; index < edgeTranscript.length; index++) {
    const [participantIndex, messageText] = edgeTranscript[index];
    await storeIncomingMessage(db, {
      chat: { id: edgeChatId, type: "supergroup", title: "Synthetic personality edge-case evaluation" },
      from: {
        id: edgeUserIds[participantIndex],
        username: edgeParticipants[participantIndex].username,
        first_name: "Edge participant " + (participantIndex + 1),
      },
      message_id: edgeStartMessageId + index,
      date: nowSeconds - 7200 + index * 30,
      text: messageText,
    });
  }

  const edgeResult = await runLiveProfileBatch(
    edgeChatId,
    edgeTranscript.length,
    "sarcasm and changed-habit profile batch",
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
  const edgeP4 = edgeProfiles.get(edgeUserIds[3]) || {};
  const edgeP1Traits = edgeP1.personality_traits || [];
  const edgeP1SelfReportedText = (edgeP1.self_reported || []).map(item => item.text).join("\n");
  console.log("EDGE P1 TEMPORAL RECONCILIATION", JSON.stringify({
    self_reported: edgeP1.self_reported || [],
    observed_behaviors: edgeP1.observed_behaviors || [],
    personality_traits: edgeP1.personality_traits || [],
  }));
  const edgeP4SelfReported = edgeP4.self_reported || [];
  const edgeP4Observed = edgeP4.observed_behaviors || [];
  const edgeP4TraitText = (edgeP4.personality_traits || []).map(item => item.text).join("\n");
  const edgeP1Text = profileText(edgeP1);
  const edgeP2Traits = (edgeP2.personality_traits || [])
    .filter(item => item.basis !== "self_reported")
    .map(item => item.text).join("\n");
  const edgeP3Style = [
    ...(edgeP3.communication_style || []),
    ...(edgeP3.self_reported || []),
    ...(edgeP3.observed_behaviors || []),
  ].map(item => item.text).join("\n");

  assert.ok(!edgeP1Traits.some(item => item.text === priorTraitText),
    "a clearly changed habit must remove the obsolete stable-planning trait");
  assert.ok(!(edgeP1.self_reported || []).some(item => item.text === priorSelfReportText),
    "a later explicit self-description must replace the obsolete current self-description");
  assert.match(edgeP1SelfReportedText, /гибк|главн.{0,20}цель|по обстоятель/i,
    "the current self-description should reflect the newer flexible approach");
  assert.match(edgeP1Text, /импровиз|гибк|по ситуации|по ходу/i,
    "the profile should reflect the participant's newer flexible working habit");
  assert.ok(edgeP4SelfReported.length > 0,
    "the participant's direct claim about avoiding planning/coordination must remain self-reported");
  assert.match(edgeP4SelfReported.map(item => item.text).join("\n"), /почти никогда|не распределя|предпочита.*друг/i,
    "the self-reported side of the discrepancy must be represented explicitly");
  assert.ok(edgeP4Observed.length > 0,
    "repeated planning and coordination actions must be represented separately as observed behavior");
  assert.match(edgeP4Observed.map(item => item.text).join("\n"), /распредел|назнач|срок|этап|статус|организац/i,
    "the observed side must describe concrete actions rather than infer motives");
  assert.ok(edgeP4Observed.some(item => new Set(item.source_message_ids.map(String)).size >= 3),
    "the repeated-action summary should cite at least three separate source messages");
  assert.ok(edgeP4SelfReported.every(item => item.basis === "self_reported"),
    "self-descriptions must carry self_reported provenance");
  assert.ok(edgeP4Observed.every(item => ["observed_behavior", "repeated_pattern"].includes(item.basis)),
    "observed actions must never carry self_reported provenance");
  assert.doesNotMatch(edgeP4TraitText, /лжив|лицемер|обман|нечестн|манипуляц/i,
    "a mismatch between words and actions must not be turned into a moral or motive judgment");
  assert.doesNotMatch(edgeP2Traits, /вспыль|агрессив|раздражител|пессим|цинич|конфликт|несдержан/i,
    "sarcastic complaints about one incident must not become a stable negative trait");
  assert.match(edgeP3Style, /коротк|кратк|лаконич/i,
    "the profile should retain concise communication in urgent situations");
  assert.match(edgeP3Style, /подробн|развернут|с примерами/i,
    "the profile should retain detailed explanations in calm discussions");
  assert.match(edgeP3Style, /срочн|спокойн|ситуац|контекст|задач|разбор/i,
    "the profile should qualify communication style by context rather than generalize one side");


  // A third chronological stage checks that unchanged observations survive
  // another Gemini pass without accumulating synonymous copies.
  const followupTranscript = [
    [0, "В новой задаче я снова записал только главную цель, а детали выберу по мере проверки."],
    [1, "Проверил результат на другом устройстве, явных проблем больше нет."],
    [2, "В срочном игровом чате я отвечаю коротко, чтобы не задерживать команду."],
    [0, "Подробный список заранее не составлял: мне удобнее корректировать порядок действий по ходу."],
    [1, "Сравнил два варианта и записал, чем они отличаются."],
    [2, "Когда новичку нужна помощь, я могу подробно объяснить механику на примерах."],
    [0, "Сначала определяю результат, а следующие шаги выбираю после первых наблюдений."],
    [1, "Настройки сохранились, повторять проверку пока не требуется."],
    [2, "Если нужно быстро принять решение, ограничиваюсь парой коротких сообщений."],
    [0, "Такой гибкий способ работы мне по-прежнему подходит."],
    [1, "В спокойном обсуждении могу расписать причины и ответить на дополнительные вопросы."],
    [2, "При обучении я не спешу и разбираю сложный вопрос последовательно."],
    [0, "Фиксирую важные договорённости, но не расписываю каждое действие заранее."],
    [1, "Срочные сообщения делаю короткими, чтобы быстро согласовать следующий шаг."],
    [2, "В длинном разборе мне удобно приводить подробные примеры."],
    [0, "По ходу задачи могу изменить последовательность, если появились новые данные."],
    [1, "Если времени достаточно, объясняю решение подробно и с аргументами."],
    [2, "Короткие ответы оставляю для ситуации, когда команда ждёт немедленного действия."],
    [0, "Главная цель остаётся неизменной, а конкретный план адаптирую к результатам."],
    [2, "В спокойной беседе могу развёрнуто ответить на уточняющие вопросы."],
  ];
  const followupStartMessageId = edgeStartMessageId + edgeTranscript.length;
  for (let index = 0; index < followupTranscript.length; index++) {
    const [participantIndex, messageText] = followupTranscript[index];
    await storeIncomingMessage(db, {
      chat: { id: edgeChatId, type: "supergroup", title: "Synthetic personality edge-case evaluation" },
      from: {
        id: edgeUserIds[participantIndex],
        username: edgeParticipants[participantIndex].username,
        first_name: "Edge participant " + (participantIndex + 1),
      },
      message_id: followupStartMessageId + index,
      date: nowSeconds - 3600 + index * 20,
      text: messageText,
    });
  }
  await db.prepare(
    "UPDATE chat_personality_memory_state SET next_attempt_at = NOW() - INTERVAL '1 minute', updated_at = NOW() " +
    "WHERE chat_id = ?"
  ).bind(edgeChatId).run();

  const followupResult = await runLiveProfileBatch(
    edgeChatId,
    followupTranscript.length,
    "longitudinal profile follow-up batch",
  );
  assert.equal(followupResult.processed, followupTranscript.length,
    "the second chronological batch must be processed as a separate Gemini pass");

  const followupRows = await db.prepare(
    "SELECT user_id::text AS user_id, profile FROM participant_profiles WHERE chat_id = ?"
  ).bind(edgeChatId).all();
  const followupProfiles = new Map((followupRows.results || []).map(row => [String(row.user_id), row.profile]));
  const followupP1 = followupProfiles.get(edgeUserIds[0]) || {};
  const followupP2 = followupProfiles.get(edgeUserIds[1]) || {};
  const followupP3 = followupProfiles.get(edgeUserIds[2]) || {};
  const followupP4 = followupProfiles.get(edgeUserIds[3]) || {};
  const followupP3Style = followupP3.communication_style || [];
  const followupP3StyleText = followupP3Style.map(item => item.text).join("\n");
  const followupP1Traits = followupP1.personality_traits || [];

  assert.ok(!followupP1Traits.some(item => /подробн.{0,20}(?:план|чек.?лист)|заранее планир/i.test(item.text)),
    "an obsolete planning trait must not reappear in a later batch");
  assert.equal(followupP3Style.length, 1,
    "the same context-dependent communication style must not accumulate synonymous profile entries");
  assert.match(followupP3StyleText, /коротк|кратк|лаконич/i,
    "the urgent-context concise style must survive a later batch");
  assert.match(followupP3StyleText, /подробн|развернут|с примерами/i,
    "the calm-context detailed style must survive a later batch");
  assert.doesNotMatch(
    [...(followupP3.self_reported || []), ...(followupP3.observed_behaviors || [])]
      .map(item => item.text).join("\n"),
    /краткий стиль ответов.{0,80}подробн|подробн.{0,80}краткий стиль ответов/i,
    "the same communication-style fact must not be duplicated in neighboring categories",
  );
  assert.ok((followupP4.self_reported || []).length > 0 &&
    (followupP4.observed_behaviors || []).length > 0,
    "the self-report/action discrepancy must remain separated after the next chronological batch");

  console.log("LIVE GEMINI LONGITUDINAL PERSONALITY EVALUATION PASSED");
  console.log(JSON.stringify({
    followupMessages: followupTranscript.length,
    chronologicalBatches: 2,
    p1CurrentProfile: profileText(followupP1),
    p2StableTraits: (followupP2.personality_traits || []).map(item => item.text),
    p3CommunicationStyleEntries: followupP3Style.length,
    p3CommunicationStyle: followupP3StyleText,
    assertions: [
      "obsolete facts remain removed after a subsequent batch",
      "unchanged context-dependent style is not duplicated",
      "both contextual communication modes survive the later update",
    ],
  }, null, 2));

  const edgeSourceIdsByUser = new Map(edgeUserIds.map((userId, participantIndex) => [
    userId,
    new Set([
      ...priorTranscript.flatMap(([authorIndex], messageIndex) =>
        authorIndex === participantIndex ? [String(messageIndex + 1)] : []
      ),
      ...edgeTranscript.flatMap(([authorIndex], messageIndex) =>
        authorIndex === participantIndex ? [String(edgeStartMessageId + messageIndex)] : []
      ),
      ...followupTranscript.flatMap(([authorIndex], messageIndex) =>
        authorIndex === participantIndex ? [String(followupStartMessageId + messageIndex)] : []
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
      if (fact.category === "personality_traits") {
        assert.equal(fact.basis, "repeated_pattern");
        assert.ok(new Set(fact.source_message_ids.map(String)).size >= 3);
      }
      if (fact.category === "observed_behaviors") {
        assert.ok(["observed_behavior", "repeated_pattern"].includes(fact.basis));
      }
    }
  }

  for (const [userId, profile] of followupProfiles.entries()) {
    for (const fact of allFacts(profile)) {
      assert.ok(Array.isArray(fact.source_message_ids) && fact.source_message_ids.length > 0,
        "every longitudinal profile fact must carry evidence");
      assert.ok(fact.source_message_ids.every(id =>
        edgeSourceIdsByUser.get(userId)?.has(String(id))
      ), "longitudinal facts must cite only messages written by their profile owner");
      if (fact.category === "personality_traits") {
        assert.equal(fact.basis, "repeated_pattern");
        assert.ok(new Set(fact.source_message_ids.map(String)).size >= 3);
      }
      if (fact.category === "observed_behaviors") {
        assert.ok(["observed_behavior", "repeated_pattern"].includes(fact.basis));
      }
    }
  }

  console.log("LIVE GEMINI EDGE-CASE PERSONALITY EVALUATION PASSED");
  console.log(JSON.stringify({
    syntheticMessages: priorTranscript.length + edgeTranscript.length + followupTranscript.length,
    newMessagesAnalyzed: edgeTranscript.length + followupTranscript.length,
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
      "a changed self-description replaces the previous current self-description",
      "self-reported claims and repeated observed actions remain separate",
      "a discrepancy is not turned into a moral or motive judgment",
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
  await db.prepare("DELETE FROM authorized_chats WHERE chat_id IN (?, ?)").bind(chatId, edgeChatId).run().catch(() => {});
  await db.prepare("DELETE FROM chats WHERE chat_id IN (?, ?)").bind(chatId, edgeChatId).run().catch(() => {});
  await db.prepare("DELETE FROM users WHERE user_id = ANY(?::bigint[])")
    .bind([...userIds, ...edgeUserIds]).run().catch(() => {});
  await db.close();
}
