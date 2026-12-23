function authorName(row) {
  if (row.sender_type === "bot") return "MIB";
  if (row.username) return "@" + row.username;
  return [row.first_name, row.last_name].filter(Boolean).join(" ") || "Участник";
}

function formatMessage(row, maxTextCharacters = 500) {
  const date = row.message_date ? new Date(row.message_date) : null;
  const originalText = String(row.text || "");
  return {
    message_id: String(row.message_id),
    date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
    author: authorName(row),
    sender_type: row.sender_type === "bot" ? "bot" : row.sender_type === "user" ? "user" : "unknown",
    text: originalText.slice(0, maxTextCharacters),
    text_length: originalText.length,
    text_truncated: originalText.length > maxTextCharacters,
    reply_to_message_id: row.reply_to_message_id == null ? null : String(row.reply_to_message_id),
  };
}

function safeLimit(value, fallback = 12, maximum = 25) {
  const number = Number(value);
  return Number.isSafeInteger(number) ? Math.max(1, Math.min(maximum, number)) : fallback;
}

function safeMessageId(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Некорректный идентификатор сообщения.");
  return String(number);
}

function normalizeMessageIds(value, maximum = 15) {
  const safeMaximum = Math.max(1, Math.min(50, Math.trunc(Number(maximum)) || 15));
  if (!Array.isArray(value) || value.length < 1 || value.length > safeMaximum) {
    throw new Error("Укажи от одного до " + safeMaximum + " идентификаторов сообщений.");
  }
  return [...new Set(value.map(safeMessageId))];
}

function normalizeQueries(value, maximum = 8, maxCharacters = 100) {
  const safeMaximum = Math.max(1, Math.min(8, Math.trunc(Number(maximum)) || 8));
  const safeCharacters = Math.max(20, Math.min(100, Math.trunc(Number(maxCharacters)) || 100));
  const raw = Array.isArray(value) ? value : [value];
  const queries = [...new Set(raw.map(item => String(item || "").trim().slice(0, safeCharacters)).filter(item => item.length >= 2))].slice(0, safeMaximum);
  if (!queries.length) throw new Error("Укажи хотя бы одну поисковую фразу длиной от двух символов.");
  return queries;
}

function normalizeParticipantSearchTerm(value) {
  const query = String(value || "").trim().replace(/^@/u, "").slice(0, 80);
  if (query.length < 2) throw new Error("Укажи username или имя участника длиной не менее двух символов.");
  return query;
}

function profileFactsForAgent(profile, categories) {
  const source = profile && typeof profile === "object" && !Array.isArray(profile) ? profile : {};
  const counts = Object.fromEntries(categories.map(category => [
    category,
    Array.isArray(source[category]) ? source[category].length : 0,
  ]));
  const facts = Object.fromEntries(categories.map(category => [
    category,
    (Array.isArray(source[category]) ? source[category] : []).slice(-4).map(fact => {
      const sourceIds = Array.isArray(fact?.source_message_ids)
        ? [...new Set(fact.source_message_ids.map(String).filter(id => /^\d{1,19}$/u.test(id)))]
        : [];
      return {
        text: String(fact?.text || "").slice(0, 180),
        confidence: String(fact?.confidence || "low"),
        basis: String(fact?.basis || "observed_behavior"),
        source_message_count: sourceIds.length,
        source_message_ids: sourceIds.slice(-3),
      };
    }),
  ]));
  return { facts, counts };
}

function selectRankedSearchCandidates(candidates, budget) {
  const rows = Array.isArray(candidates) ? candidates : [];
  const safeBudget = Math.max(0, Math.floor(Number(budget) || 0));
  if (rows.length <= safeBudget) return { selected: rows, remaining: [] };
  if (safeBudget === 0) return { selected: [], remaining: rows };

  const selectedIndexes = new Set();
  const addIndex = index => {
    if (selectedIndexes.size < safeBudget && Number.isInteger(index) && index >= 0 && index < rows.length) {
      selectedIndexes.add(index);
    }
  };
  const byRank = rows
    .map((row, index) => ({
      index,
      relevanceRank: Number(row.relevance_rank) || (index + 1),
      oldestRank: Number(row.oldest_rank) || Number.MAX_SAFE_INTEGER,
      newestRank: Number(row.newest_rank) || Number.MAX_SAFE_INTEGER,
    }))
    .sort((left, right) => left.relevanceRank - right.relevanceRank || left.index - right.index);

  if (safeBudget === 1) {
    addIndex(byRank[0]?.index);
  } else {
    // Keep the highest-ranked semantic candidates while reserving timeline anchors.
    const includeMiddle = safeBudget >= 5;
    const relevanceSlots = Math.max(0, safeBudget - (includeMiddle ? 3 : 2));
    for (const item of byRank.slice(0, relevanceSlots)) addIndex(item.index);

    const oldest = [...byRank].sort((left, right) =>
      left.oldestRank - right.oldestRank || left.index - right.index
    );
    const newest = [...byRank].sort((left, right) =>
      left.newestRank - right.newestRank || left.index - right.index
    );
    addIndex(oldest[0]?.index);
    addIndex(newest[0]?.index);

    if (includeMiddle) {
      const matchedCount = Math.max(0, Number(rows[0]?.matched_count) || 0);
      const middleRank = Math.ceil((matchedCount + 1) / 2);
      const middle = oldest.find(item =>
        item.oldestRank === middleRank ||
        item.oldestRank === Math.floor((matchedCount + 1) / 2)
      );
      addIndex(middle?.index);
    }

    for (const item of byRank) {
      if (selectedIndexes.size >= safeBudget) break;
      addIndex(item.index);
    }
  }

  const selected = [...selectedIndexes]
    .sort((left, right) =>
      (Number(rows[left]?.relevance_rank) || (left + 1)) -
      (Number(rows[right]?.relevance_rank) || (right + 1)) || left - right
    );
  const selectedSet = new Set(selectedIndexes);
  return {
    selected: selected.map(index => rows[index]),
    remaining: rows.filter((_row, index) => !selectedSet.has(index)),
  };
}

function normalizeTopicSourceIds(value, maximum = 80) {
  const safeMaximum = Math.max(1, Math.min(80, Math.trunc(Number(maximum)) || 80));
  const seen = new Set();
  const ids = [];
  for (const item of Array.isArray(value) ? value : []) {
    const id = String(item ?? "").trim();
    const number = Number(id);
    if (!/^\d{1,20}$/.test(id) || !Number.isSafeInteger(number) || number <= 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= safeMaximum) break;
  }
  return ids;
}

function summarizeTopicSourceCoverage(sourceIds, messages) {
  const availableIds = new Set((messages || []).map(message => String(message.message_id)));
  const missingSourceIds = sourceIds.filter(id => !availableIds.has(id));
  return {
    requested_source_count: sourceIds.length,
    available_source_count: sourceIds.length - missingSourceIds.length,
    missing_source_count: missingSourceIds.length,
    missing_source_ids: missingSourceIds,
    complete: sourceIds.length > 0 && missingSourceIds.length === 0,
  };
}

async function loadTopicSourceCoverage(db, chatId, sourceIds, currentMessageId) {
  if (!sourceIds.length) return summarizeTopicSourceCoverage(sourceIds, []);
  const result = await db.prepare(
    "SELECT selected.message_id::text AS message_id " +
    "FROM unnest(?::bigint[]) WITH ORDINALITY AS selected(message_id, ordinal) " +
    "JOIN messages AS m ON m.chat_id = ? AND m.message_id = selected.message_id AND m.message_id < ? " +
    "WHERE m.text IS NOT NULL AND BTRIM(m.text) <> '' " +
    "ORDER BY selected.ordinal"
  ).bind(sourceIds, chatId, currentMessageId ?? Number.MAX_SAFE_INTEGER).all();
  return summarizeTopicSourceCoverage(sourceIds, result.results || []);
}

function textPredicates(queries, params) {
  const clauses = queries.map(query => {
    params.push(query);
    return "strpos(lower(COALESCE(m.text, '')), lower(?)) > 0";
  });
  return "(" + clauses.join(" OR ") + ")";
}

async function findChatParticipantCandidates(db, chatId, messageBoundary, searchTerm, maximum = 6) {
  const safeMaximum = Math.max(1, Math.min(20, Math.trunc(Number(maximum)) || 6));
  const result = await db.prepare(
    "WITH participant_ids AS (" +
    "SELECT user_id FROM messages WHERE chat_id = ? AND sender_type = 'user' " +
    "AND user_id IS NOT NULL AND message_id < ? " +
    "UNION " +
    "SELECT user_id FROM participant_profiles WHERE chat_id = ? " +
    "AND (analyzed_through_message_id IS NULL OR analyzed_through_message_id < ?) " +
    "UNION SELECT event.actor_user_id AS user_id FROM participant_interaction_events AS event " +
    "JOIN participant_interaction_journal_state AS journal ON journal.chat_id = event.chat_id " +
    "WHERE event.chat_id = ? AND event.source_message_id < ? AND event.occurred_at >= journal.started_at " +
    "UNION SELECT event.target_user_id AS user_id FROM participant_interaction_events AS event " +
    "JOIN participant_interaction_journal_state AS journal ON journal.chat_id = event.chat_id " +
    "WHERE event.chat_id = ? AND event.source_message_id < ? AND event.occurred_at >= journal.started_at" +
    ") " +
    "SELECT u.user_id::text AS user_id, u.username, u.first_name, u.last_name, " +
    "COUNT(DISTINCT m.message_id)::integer AS message_count, MAX(m.message_date)::text AS last_message_at " +
    "FROM participant_ids AS candidate " +
    "JOIN users AS u ON u.user_id = candidate.user_id " +
    "LEFT JOIN messages AS m ON m.chat_id = ? AND m.user_id = u.user_id " +
    "AND m.sender_type = 'user' AND m.message_id < ? " +
    "WHERE NOT EXISTS (SELECT 1 FROM blocked_users AS blocked WHERE blocked.user_id = u.user_id) " +
    "AND (strpos(lower(COALESCE(u.username, '')), lower(?)) > 0 " +
    "OR strpos(lower(CONCAT_WS(' ', u.first_name, u.last_name)), lower(?)) > 0) " +
    "GROUP BY u.user_id, u.username, u.first_name, u.last_name " +
    "ORDER BY CASE WHEN lower(COALESCE(u.username, '')) = lower(?) THEN 0 " +
    "WHEN lower(trim(CONCAT_WS(' ', u.first_name, u.last_name))) = lower(?) THEN 1 ELSE 2 END, " +
    "COUNT(DISTINCT m.message_id) DESC LIMIT " + safeMaximum
  ).bind(
    chatId, messageBoundary, chatId, messageBoundary,
    chatId, messageBoundary, chatId, messageBoundary, chatId, messageBoundary,
    searchTerm, searchTerm, searchTerm, searchTerm
  ).all();
  return result.results || [];
}

export function createChatAgentTools({ db, chatId, currentMessageId, analysisJobId = null, topicSourceIds = [], toolSettings = {} }) {
  const boundedSetting = (value, fallback, minimum, maximum) => {
    const number = Number(value);
    return Number.isFinite(number)
      ? Math.max(minimum, Math.min(maximum, Math.trunc(number)))
      : fallback;
  };
  const limits = {
    searchMaxQueries: boundedSetting(toolSettings.searchMaxQueries, 8, 1, 8),
    searchQueryMaxCharacters: boundedSetting(toolSettings.searchQueryMaxCharacters, 100, 20, 100),
    searchPerSideLimit: boundedSetting(toolSettings.searchPerSideLimit, 2, 1, 5),
    searchResultLimit: boundedSetting(toolSettings.searchResultLimit, 35, 1, 80),
    searchExcerptMaxCharacters: boundedSetting(toolSettings.searchExcerptMaxCharacters, 120, 40, 1_000),
    batchContextMaxMessages: boundedSetting(toolSettings.batchContextMaxMessages, 15, 1, 50),
    batchContextMessageCharacters: boundedSetting(toolSettings.batchContextMessageCharacters, 500, 50, 4_096),
    singleContextMaxCharacters: boundedSetting(toolSettings.singleContextMaxCharacters, 4_096, 100, 4_096),
    adjacentContextMaxCharacters: boundedSetting(toolSettings.adjacentContextMaxCharacters, 350, 50, 2_048),
    defaultBeforeContextMessages: boundedSetting(toolSettings.defaultBeforeContextMessages, 3, 0, 5),
    defaultAfterContextMessages: boundedSetting(toolSettings.defaultAfterContextMessages, 3, 0, 5),
    participantProfileCandidateLimit: boundedSetting(toolSettings.participantProfileCandidateLimit, 6, 1, 20),
    selectedTopicSearchResultLimit: boundedSetting(toolSettings.selectedTopicSearchResultLimit, 12, 1, 50),
    selectedTopicSourceMaxMessages: boundedSetting(toolSettings.selectedTopicSourceMaxMessages, 80, 1, 80),
    selectedTopicSourceMessageCharacters: boundedSetting(toolSettings.selectedTopicSourceMessageCharacters, 500, 50, 4_096),
  };
  const allTopicSourceIds = normalizeTopicSourceIds(topicSourceIds, 80);
  const safeTopicSourceIds = allTopicSourceIds.slice(0, limits.selectedTopicSourceMaxMessages);
  const omittedTopicSourceIds = allTopicSourceIds.slice(limits.selectedTopicSourceMaxMessages);
  const applyTopicSourceLimit = coverage => ({
    ...coverage,
    included_source_count: safeTopicSourceIds.length,
    configured_source_limit: limits.selectedTopicSourceMaxMessages,
    excluded_by_limit_count: omittedTopicSourceIds.length,
    excluded_by_limit_ids: omittedTopicSourceIds,
    complete: coverage.complete === true && omittedTopicSourceIds.length === 0,
  });
  const tools = [
    {
      name: "search_chat_messages",
      description: "Искать в общей сохранённой истории текущей разрешённой группы по нескольким фразам за один вызов. Использует точное совпадение и полнотекстовую нормализацию русских/английских словоформ; выборка ограничена настройками лаборатории. Поиск всё ещё не является смысловым доказательством: проверяй полный текст и контекст через get_chat_message_contexts и get_chat_message_context.",
      parameters: {
        type: "object",
        properties: {
          queries: { type: "array", minItems: 1, maxItems: limits.searchMaxQueries, items: { type: "string", minLength: 2, maxLength: limits.searchQueryMaxCharacters }, description: "До " + limits.searchMaxQueries + " коротких буквальных фраз для разных аспектов вопроса; например бот, помощник, API, токены, нейросеть." },
          aspect_ids: { type: "array", minItems: 1, maxItems: limits.searchMaxQueries, items: { type: "string", minLength: 1, maxLength: 80 }, description: "Необязательные ID аспектов в том же порядке, что и queries. Для точной привязки дополнительного поиска." },
          query: { type: "string", minLength: 2, maxLength: limits.searchQueryMaxCharacters, description: "Одна поисковая фраза для совместимости с прежними вызовами; предпочитай queries." },
          author: { type: "string", minLength: 2, maxLength: 80, description: "Необязательное имя или username автора." },
          per_side_limit: { type: "integer", minimum: 1, maximum: limits.searchPerSideLimit, description: "Сколько старейших и новейших совпадений вернуть для каждой фразы." },
          limit: { type: "integer", minimum: 1, maximum: Math.min(15, limits.searchPerSideLimit * 2), description: "Устаревший лимит; ограничивается настройкой сообщений с каждого края." },
          before_message_id: { type: "integer", minimum: 1, description: "Необязательная верхняя граница Telegram message_id." },
          after_message_id: { type: "integer", minimum: 1, description: "Необязательная нижняя граница Telegram message_id." },
        },
        required: ["queries"],
        additionalProperties: false,
      },
    },
    {
      name: "get_chat_message_contexts",
      description: "Пакетно получить до " + limits.batchContextMaxMessages + " найденных сообщений из общей истории текущей группы (до " + limits.batchContextMessageCharacters + " символов на сообщение). Результат помечает text_truncated для длинных сообщений. Чтобы проверить полную исходную реплику, открой её через get_chat_message_context с before_count=0 и after_count=0.",
      parameters: {
        type: "object",
        properties: {
          message_ids: {
            type: "array",
            minItems: 1,
            maxItems: limits.batchContextMaxMessages,
            items: { type: "integer", minimum: 1 },
            description: "Точные Telegram message_id, полученные из результатов поиска; максимум " + limits.batchContextMaxMessages + ".",
          },
        },
        required: ["message_ids"],
        additionalProperties: false,
      },
    },
    {
      name: "get_chat_message_context",
      description: "Получить исходное сообщение и несколько непосредственно соседних реплик из общей сохранённой истории текущей группы. Для проверки сообщений выбранной темы используй отдельный инструмент контекста темы.",
      parameters: {
        type: "object",
        properties: {
          message_id: { type: "integer", minimum: 1, description: "Точный Telegram message_id найденного сообщения." },
          before_count: { type: "integer", minimum: 0, maximum: 5, description: "Соседние сообщения до цели; по умолчанию " + limits.defaultBeforeContextMessages + "." },
          after_count: { type: "integer", minimum: 0, maximum: 5, description: "Соседние сообщения после цели; по умолчанию " + limits.defaultAfterContextMessages + "." },
        },
        required: ["message_id"],
        additionalProperties: false,
      },
    },
    {
      name: "count_chat_participants",
      description: "Точно подсчитать уникальных участников среди сообщений текущей группы, содержащих одну или несколько буквальных поисковых фраз. Число относится только к найденным совпадениям, а не автоматически ко всей теме.",
      parameters: {
        type: "object",
        properties: {
          queries: { type: "array", minItems: 1, maxItems: limits.searchMaxQueries, items: { type: "string", minLength: 2, maxLength: limits.searchQueryMaxCharacters } },
        },
        required: ["queries"],
        additionalProperties: false,
      },
    },

  ];

  if (!analysisJobId) {
    tools.push(
      {
        name: "get_chat_pair_interactions",
        description: "Проверить долговременную историю прямых Telegram-ответов между двумя участниками текущей группы. Журнал сохраняет только метаданные reply-связей и переживает обычное удаление исходных сообщений по retention; он не копирует текст переписки и не импортирует связи, возникшие до включения функции. Возвращает точные счётчики и динамику за последние шесть последовательных 30-дневных интервалов; периоды до начала наблюдения не выдаются за нулевую активность, а неполный первый интервал помечается. Примеры показывают текст только если исходные сообщения ещё доступны. Это не все формы общения и не доказательство дружбы, близости, конфликта или личных чувств.",
        parameters: {
          type: "object",
          properties: {
            participant_a: { type: "string", minLength: 2, maxLength: 80 },
            participant_b: { type: "string", minLength: 2, maxLength: 80 },
          },
          required: ["participant_a", "participant_b"],
          additionalProperties: false,
        },
      }
    );

    tools.push(
      {
        name: "get_chat_participant_profile",
        description: "Прочитать сохранённую память о конкретном участнике текущей разрешённой группы. Используй, когда собеседник спрашивает, что MIB помнит или знает о другом участнике. Ищи по username или имени; если совпадений несколько, не выбирай сам — верни неоднозначность и попроси уточнение. Профиль содержит пересматриваемые самоописания и наблюдения, а не окончательную истину. Чужие мнения запрашивай только если вопрос прямо касается того, что другие говорят об этом человеке; они всегда помечаются как непроверенные и снабжаются автором.",
        parameters: {
          type: "object",
          properties: {
            participant: { type: "string", minLength: 2, maxLength: 80, description: "Username (можно с @) или имя участника, найденное в текущей группе." },
            include_third_party_opinions: { type: "boolean", description: "Установи true только когда собеседник прямо спрашивает о чужих мнениях или о том, что другие участники говорят об этом человеке." },
          },
          required: ["participant"],
          additionalProperties: false,
        },
      }
    );
  }

  if (analysisJobId) {
    tools.push(
      {
        name: "get_selected_topic_message_context",
        description: "Получить сообщение и соседние реплики только среди точных message ID из source_ids выбранной темы каталога. Если сообщение отсутствует или не входит в этот список, результат будет found=false. Не используй общую историю для подмены выбранных источников.",
        parameters: {
          type: "object",
          properties: {
            message_id: { type: "integer", minimum: 1 },
            before_count: { type: "integer", minimum: 0, maximum: 5, description: "Количество соседних сообщений до цели; по умолчанию " + limits.defaultBeforeContextMessages + "." },
            after_count: { type: "integer", minimum: 0, maximum: 5, description: "Количество соседних сообщений после цели; по умолчанию " + limits.defaultAfterContextMessages + "." },
          },
          required: ["message_id"],
          additionalProperties: false,
        },
      },
      {
        name: "get_selected_topic_sources",
        description: "Получить сообщения по точным ID из source_ids выбранной темы, прошедшим лимит лаборатории. Результат включает source_coverage, недоступные ID и excluded_by_limit_count. Это отобранные доказательные источники, а не гарантированно полный перечень всей дискуссии; не выдавай их за полный период.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        name: "search_selected_topic_messages",
        description: "Искать буквальные фразы строго среди точных message ID из source_ids выбранной темы каталога, прошедших лимит лаборатории. Не расширяй поиск на общую историю. В source_coverage проверяй отсутствующие ID и excluded_by_limit_count; при любом неполном охвате прямо сообщи об этом.",
        parameters: {
          type: "object",
          properties: {
            queries: { type: "array", minItems: 1, maxItems: limits.searchMaxQueries, items: { type: "string", minLength: 2, maxLength: limits.searchQueryMaxCharacters } },
            limit: { type: "integer", minimum: 1, maximum: limits.selectedTopicSearchResultLimit },
          },
          required: ["queries"],
          additionalProperties: false,
        },
      },
      {
        name: "count_selected_topic_participants",
        description: "Точно подсчитать уникальных участников среди доступных сообщений, входящих в сохранённый набор ID выбранного задания анализа и совпадающих с одной или несколькими буквальными поисковыми фразами. Результат точен для совпавших сообщений; нельзя выдавать его за полный охват темы без проверки полноты поисковых фраз.",
        parameters: {
          type: "object",
          properties: {
            queries: { type: "array", minItems: 1, maxItems: limits.searchMaxQueries, items: { type: "string", minLength: 2, maxLength: limits.searchQueryMaxCharacters } },
          },
          required: ["queries"],
          additionalProperties: false,
        },
      },
    );
  }

  async function selectRows(where, params, limit, order = "DESC") {
    const sql =
      "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, " +
      "u.username, u.first_name, u.last_name " +
      "FROM messages AS m LEFT JOIN users AS u ON u.user_id = m.user_id " +
      "WHERE " + where + " ORDER BY m.message_date " + order + ", m.message_id " + order + " LIMIT ?";
    params.push(limit);
    const result = await db.prepare(sql).bind(...params).all();
    const rows = (result.results || []).map(formatMessage);
    return order === "DESC" ? rows.reverse() : rows;
  }

  async function execute(name, args) {
    if (name === "search_chat_messages") {
      const queries = normalizeQueries(args.queries ?? args.query, limits.searchMaxQueries, limits.searchQueryMaxCharacters);
      const perSideLimit = safeLimit(args.per_side_limit ?? args.limit, limits.searchPerSideLimit, limits.searchPerSideLimit);
      const params = [queries, chatId, currentMessageId ?? Number.MAX_SAFE_INTEGER];
      let filters = "";
      if (args.author != null && String(args.author).trim()) {
        params.push(String(args.author).trim().slice(0, 80));
        filters += " AND strpos(lower(CONCAT_WS(' ', u.username, u.first_name, u.last_name)), lower(?)) > 0";
      }
      if (args.before_message_id != null) {
        params.push(safeMessageId(args.before_message_id));
        filters += " AND m.message_id < ?";
      }
      if (args.after_message_id != null) {
        params.push(safeMessageId(args.after_message_id));
        filters += " AND m.message_id > ?";
      }

      // Combine exact lookup with Russian/English full-text normalization.
      // For frequent phrases, rank by lexical relevance but retain temporal anchors
      // so the first proposal, middle discussion and latest outcome remain visible.
      const result = await db.prepare(
        "WITH search_terms AS (" +
        "SELECT query, ordinal, " +
        "(plainto_tsquery('russian', query) || plainto_tsquery('english', query)) AS normalized_query " +
        "FROM unnest(?::text[]) WITH ORDINALITY AS term(query, ordinal)" +
        "), matching_rows AS (" +
        "SELECT terms.query AS search_query, terms.ordinal AS search_ordinal, " +
        "m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, " +
        "u.username, u.first_name, u.last_name, " +
        "CASE " +
        "WHEN strpos(lower(m.text), lower(terms.query)) > 0 THEN 'exact' " +
        "WHEN (to_tsvector('russian', COALESCE(m.text, '')) || " +
        "to_tsvector('english', COALESCE(m.text, ''))) @@ terms.normalized_query THEN 'full_text' " +
        "WHEN terms.query ~* '(команд|slash|слеш)' AND m.text ~* '(^|[^[:alnum:]_])/[a-z][a-z0-9_-]{1,}' THEN 'command_list' " +
        "ELSE 'fuzzy' END AS match_type, " +
        "(CASE " +
        "WHEN strpos(lower(m.text), lower(terms.query)) > 0 THEN 2.0 " +
        "WHEN (to_tsvector('russian', COALESCE(m.text, '')) || " +
        "to_tsvector('english', COALESCE(m.text, ''))) @@ terms.normalized_query THEN " +
        "1.0 + ts_rank_cd((to_tsvector('russian', COALESCE(m.text, '')) || " +
        "to_tsvector('english', COALESCE(m.text, ''))), terms.normalized_query) " +
        "WHEN terms.query ~* '(команд|slash|слеш)' AND m.text ~* '(^|[^[:alnum:]_])/[a-z][a-z0-9_-]{1,}' THEN 3.0 " +
        "ELSE 0.25 + strict_word_similarity(lower(terms.query), lower(m.text)) * 0.25 " +
        "END)::real AS relevance_score " +
        "FROM search_terms AS terms " +
        "JOIN messages AS m ON m.chat_id = ? AND m.message_id < ? AND m.text IS NOT NULL " +
        "LEFT JOIN users AS u ON u.user_id = m.user_id " +
        "WHERE 1 = 1" + filters +
        " AND (strpos(lower(m.text), lower(terms.query)) > 0 " +
        "OR (to_tsvector('russian', COALESCE(m.text, '')) || " +
        "to_tsvector('english', COALESCE(m.text, ''))) @@ terms.normalized_query " +
        "OR (char_length(terms.query) >= 4 AND lower(m.text) %>> lower(terms.query))) " +
        "AND (terms.query !~* '(команд|slash|слеш)' OR m.text ~* '(^|[^[:alnum:]_])/[a-z][a-z0-9_-]{1,}') " +
        "), ranked_matches AS (" +
        "SELECT matching_rows.*, " +
        "COUNT(*) OVER (PARTITION BY search_ordinal)::integer AS matched_count, " +
        "ROW_NUMBER() OVER (PARTITION BY search_ordinal ORDER BY relevance_score DESC, message_id ASC) AS relevance_rank, " +
        "ROW_NUMBER() OVER (PARTITION BY search_ordinal ORDER BY message_id ASC) AS oldest_rank, " +
        "ROW_NUMBER() OVER (PARTITION BY search_ordinal ORDER BY message_id DESC) AS newest_rank " +
        "FROM matching_rows" +
        ") " +
        "SELECT * FROM ranked_matches " +
        "WHERE matched_count <= 30 OR relevance_rank <= ? OR oldest_rank <= ? OR newest_rank <= ? " +
        "OR oldest_rank IN (FLOOR((matched_count + 1)::numeric / 2)::integer, CEIL((matched_count + 1)::numeric / 2)::integer) " +
        "ORDER BY search_ordinal ASC, relevance_rank ASC, message_id ASC"
      ).bind(...params, limits.searchResultLimit, perSideLimit, perSideLimit).all();

      const queryResults = queries.map(query => ({
        query,
        matched_count: 0,
        returned_message_ids: [],
      }));
      const candidatesByQuery = queries.map(() => []);
      const seenByQuery = queries.map(() => new Set());
      for (const row of result.results || []) {
        const queryIndex = Number(row.search_ordinal) - 1;
        const queryResult = queryResults[queryIndex];
        if (!queryResult) continue;
        queryResult.matched_count = Number(row.matched_count || 0);
        const id = String(row.message_id);
        if (seenByQuery[queryIndex].has(id)) continue;
        seenByQuery[queryIndex].add(id);
        candidatesByQuery[queryIndex].push(row);
      }

      // First allocate each phrase a fair share of the common budget, sampling
      // evenly across its own timeline. A common early phrase must not starve
      // later aspects, and a low-frequency phrase must not lose its recent hits.
      const baseBudget = Math.floor(limits.searchResultLimit / queries.length);
      const remainderBudget = limits.searchResultLimit % queries.length;
      const sampledCandidatesByQuery = [];
      const remainingCandidatesByQuery = [];
      for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
        const candidates = candidatesByQuery[queryIndex];
        const budget = baseBudget + (queryIndex < remainderBudget ? 1 : 0);
        if (candidates.length <= budget) {
          sampledCandidatesByQuery.push(candidates);
          remainingCandidatesByQuery.push([]);
          continue;
        }

        const allocation = selectRankedSearchCandidates(candidates, budget);
        sampledCandidatesByQuery.push(allocation.selected);
        remainingCandidatesByQuery.push(allocation.remaining);
      }

      const messagesById = new Map();
      const consumeCandidateQueues = queues => {
        const cursors = queries.map(() => 0);
        let hasMoreCandidates = true;
        while (hasMoreCandidates) {
          hasMoreCandidates = false;
          for (let queryIndex = 0; queryIndex < queries.length; queryIndex++) {
            const candidates = queues[queryIndex];
            if (cursors[queryIndex] >= candidates.length) continue;
            hasMoreCandidates = true;
            const row = candidates[cursors[queryIndex]++];
            const id = String(row.message_id);
            const queryResult = queryResults[queryIndex];
            const existing = messagesById.get(id);
            if (existing) {
              if (!existing.matched_queries.includes(row.search_query)) {
                existing.matched_queries.push(row.search_query);
              }
              const matchType = String(row.match_type || "exact");
              if (!existing.match_types.includes(matchType)) existing.match_types.push(matchType);
              existing.relevance_score = Math.max(Number(existing.relevance_score || 0), Number(row.relevance_score || 0));
              if (!queryResult.returned_message_ids.includes(id)) {
                queryResult.returned_message_ids.push(id);
              }
              continue;
            }
            if (messagesById.size >= limits.searchResultLimit) continue;

            // Keep a short search excerpt; selected IDs can be expanded with a
            // context tool before an agent treats them as evidence.
            const message = formatMessage(row, limits.searchExcerptMaxCharacters);
            messagesById.set(id, {
              message_id: message.message_id,
              author: message.author,
              sender_type: message.sender_type,
              text: message.text,
              reply_to_message_id: message.reply_to_message_id,
              matched_queries: [row.search_query],
              match_types: [String(row.match_type || "exact")],
              relevance_score: Number(row.relevance_score || 0),
            });
            queryResult.returned_message_ids.push(id);
          }
        }
      };

      consumeCandidateQueues(sampledCandidatesByQuery);
      // Overlapping search phrases may have selected the same message. Use
      // leftover candidates to fill the unused slots without losing fairness
      // in the first pass.
      if (messagesById.size < limits.searchResultLimit) consumeCandidateQueues(remainingCandidatesByQuery);
      const messages = [...messagesById.values()]
        .sort((left, right) => Number(left.message_id) - Number(right.message_id));
      return {
        query_results: queryResults,
        returned_messages: messages.length,
        messages,
      };
    }

    if (name === "get_chat_message_contexts") {
      const messageIds = normalizeMessageIds(args.message_ids, limits.batchContextMaxMessages);
      const result = await db.prepare(
        "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, " +
        "u.username, u.first_name, u.last_name " +
        "FROM messages AS m LEFT JOIN users AS u ON u.user_id = m.user_id " +
        "WHERE m.chat_id = ? AND m.message_id = ANY(?::bigint[]) AND m.message_id < ? " +
        "ORDER BY m.message_id ASC"
      ).bind(chatId, messageIds, currentMessageId ?? Number.MAX_SAFE_INTEGER).all();
      const rows = result.results || [];
      const foundIds = new Set(rows.map(row => String(row.message_id)));
      return {
        requested_count: messageIds.length,
        found_count: rows.length,
        missing_message_ids: messageIds.filter(id => !foundIds.has(id)),
        messages: rows.map(row => formatMessage(row, limits.batchContextMessageCharacters)),
      };
    }

    if (name === "get_chat_message_context" || name === "get_selected_topic_message_context") {
      const messageId = safeMessageId(args.message_id);
      const beforeCount = Math.max(0, Math.min(5, Number(args.before_count ?? limits.defaultBeforeContextMessages) || 0));
      const afterCount = Math.max(0, Math.min(5, Number(args.after_count ?? limits.defaultAfterContextMessages) || 0));
      const selectedOnly = name === "get_selected_topic_message_context";
      if (selectedOnly && !analysisJobId) throw new Error("Нет активной сессии анализа выбранной темы.");
      if (selectedOnly && !safeTopicSourceIds.length) {
        return {
          found: false,
          scope: "source_ids выбранной темы каталога",
          source_coverage: summarizeTopicSourceCoverage(safeTopicSourceIds, []),
          messages: [],
        };
      }
      const snapshotFilter = selectedOnly
        ? " AND m.message_id = ANY(?::bigint[])"
        : "";
      const makeParams = boundary => selectedOnly
        ? [chatId, boundary, currentMessageId ?? Number.MAX_SAFE_INTEGER, safeTopicSourceIds]
        : [chatId, boundary, currentMessageId ?? Number.MAX_SAFE_INTEGER];
      const [targetResult, beforeResult, afterResult, sourceCoverage] = await Promise.all([
        db.prepare(
          "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, u.username, u.first_name, u.last_name " +
          "FROM messages m LEFT JOIN users u ON u.user_id = m.user_id " +
          "WHERE m.chat_id = ? AND m.message_id = ? AND m.message_id < ?" + snapshotFilter
        ).bind(...makeParams(messageId)).all(),
        db.prepare(
          "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, u.username, u.first_name, u.last_name " +
          "FROM messages m LEFT JOIN users u ON u.user_id = m.user_id " +
          "WHERE m.chat_id = ? AND m.message_id < ? AND m.message_id < ?" + snapshotFilter +
          " ORDER BY m.message_id DESC LIMIT ?"
        ).bind(...makeParams(messageId), beforeCount).all(),
        db.prepare(
          "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, u.username, u.first_name, u.last_name " +
          "FROM messages m LEFT JOIN users u ON u.user_id = m.user_id " +
          "WHERE m.chat_id = ? AND m.message_id > ? AND m.message_id < ?" + snapshotFilter +
          " ORDER BY m.message_id ASC LIMIT ?"
        ).bind(...makeParams(messageId), afterCount).all(),
        selectedOnly
          ? loadTopicSourceCoverage(db, chatId, safeTopicSourceIds, currentMessageId)
          : Promise.resolve(null),
      ]);
      const before = (beforeResult.results || []).reverse().map(row => formatMessage(row, limits.adjacentContextMaxCharacters));
      const target = (targetResult.results || []).map(row => formatMessage(row, limits.singleContextMaxCharacters));
      const after = (afterResult.results || []).map(row => formatMessage(row, limits.adjacentContextMaxCharacters));
      return {
        found: target.length > 0,
        scope: selectedOnly ? "только сохранённые source_ids выбранной темы" : "общая сохранённая история текущей группы",
        ...(selectedOnly ? { source_coverage: sourceCoverage } : {}),
        messages: [...before, ...target, ...after],
      };
    }

    if (name === "get_chat_pair_interactions") {
      const participantASearch = normalizeParticipantSearchTerm(args.participant_a);
      const participantBSearch = normalizeParticipantSearchTerm(args.participant_b);
      const messageBoundary = currentMessageId ?? Number.MAX_SAFE_INTEGER;
      const participantAResults = await findChatParticipantCandidates(db, chatId, messageBoundary, participantASearch);
      if (!participantAResults.length) {
        return { found: false, unresolved_participant: "participant_a", search: participantASearch };
      }
      if (participantAResults.length > 1) {
        return {
          found: false,
          ambiguous: true,
          unresolved_participant: "participant_a",
          matches: participantAResults.map(row => ({
            name: [row.first_name, row.last_name].filter(Boolean).join(" ") || "Участник",
            username: row.username ? "@" + row.username : null,
            message_count: Number(row.message_count || 0),
          })),
          truncated: participantAResults.length === 6,
        };
      }
      const participantBResults = await findChatParticipantCandidates(db, chatId, messageBoundary, participantBSearch);
      if (!participantBResults.length) {
        return { found: false, unresolved_participant: "participant_b", search: participantBSearch };
      }
      if (participantBResults.length > 1) {
        return {
          found: false,
          ambiguous: true,
          unresolved_participant: "participant_b",
          matches: participantBResults.map(row => ({
            name: [row.first_name, row.last_name].filter(Boolean).join(" ") || "Участник",
            username: row.username ? "@" + row.username : null,
            message_count: Number(row.message_count || 0),
          })),
          truncated: participantBResults.length === 6,
        };
      }

      const participantA = participantAResults[0];
      const participantB = participantBResults[0];
      if (String(participantA.user_id) === String(participantB.user_id)) {
        return { found: false, same_participant: true, note: "Для сравнения нужны два разных участника." };
      }

      const participantIds = [String(participantA.user_id), String(participantB.user_id)];
      const interactionCte =
        "WITH interactions AS (" +
        "SELECT event.source_message_id::text AS message_id, event.occurred_at AS message_date, " +
        "event.actor_user_id::text AS replier_user_id, event.target_message_id::text AS reply_to_message_id, " +
        "event.target_message_id::text AS parent_message_id, event.target_user_id::text AS parent_user_id " +
        "FROM participant_interaction_events AS event " +
        "WHERE event.chat_id = ? AND event.source_message_id < ? " +
        "AND ((event.actor_user_id = ? AND event.target_user_id = ?) " +
        "OR (event.actor_user_id = ? AND event.target_user_id = ?)) " +
        "AND event.occurred_at >= (SELECT started_at FROM participant_interaction_journal_state WHERE chat_id = event.chat_id) " +
        "AND NOT EXISTS (SELECT 1 FROM blocked_users AS blocked " +
        "WHERE blocked.user_id IN (event.actor_user_id, event.target_user_id))" +
        ") ";
      const pairParams = [
        chatId, messageBoundary,
        participantIds[0], participantIds[1], participantIds[1], participantIds[0],
      ];
      const stats = await db.prepare(
        interactionCte +
        "SELECT COUNT(*)::integer AS total_direct_replies, " +
        "COUNT(*) FILTER (WHERE replier_user_id = ?)::integer AS a_replied_to_b, " +
        "COUNT(*) FILTER (WHERE replier_user_id = ?)::integer AS b_replied_to_a " +
        "FROM interactions"
      ).bind(...pairParams, participantIds[0], participantIds[1]).first();
      const examples = await db.prepare(
        interactionCte +
        ", ranked AS (" +
        "SELECT interactions.*, " +
        "ROW_NUMBER() OVER (ORDER BY message_date ASC, message_id ASC) AS oldest_rank, " +
        "ROW_NUMBER() OVER (ORDER BY message_date DESC, message_id DESC) AS newest_rank " +
        "FROM interactions" +
        ") " +
        "SELECT ranked.*, source.text AS source_text, target.text AS parent_text, " +
        "target.message_date AS parent_message_date, " +
        "replier.username AS replier_username, replier.first_name AS replier_first_name, replier.last_name AS replier_last_name, " +
        "parent_author.username AS parent_username, parent_author.first_name AS parent_first_name, parent_author.last_name AS parent_last_name " +
        "FROM ranked " +
        "LEFT JOIN messages AS source ON source.chat_id = ? AND source.message_id::text = ranked.message_id " +
        "LEFT JOIN messages AS target ON target.chat_id = ? AND target.message_id::text = ranked.parent_message_id " +
        "LEFT JOIN users AS replier ON replier.user_id::text = ranked.replier_user_id " +
        "LEFT JOIN users AS parent_author ON parent_author.user_id::text = ranked.parent_user_id " +
        "WHERE oldest_rank <= 5 OR newest_rank <= 5 " +
        "ORDER BY message_date ASC, message_id ASC"
      ).bind(...pairParams, chatId, chatId).all();
      const interactionExamples = (examples.results || []).map(row => {
        const sourceText = row.source_text ?? row.text ?? null;
        const message = formatMessage({
          message_id: row.message_id,
          message_date: row.message_date,
          text: sourceText,
          sender_type: "user",
          username: row.replier_username,
          first_name: row.replier_first_name,
          last_name: row.replier_last_name,
          reply_to_message_id: row.reply_to_message_id,
        }, 350);
        message.text_available = sourceText != null;
        if (!message.text_available) message.text = null;
        const repliedTo = formatMessage({
          message_id: row.parent_message_id,
          message_date: row.parent_message_date,
          text: row.parent_text,
          sender_type: "user",
          username: row.parent_username,
          first_name: row.parent_first_name,
          last_name: row.parent_last_name,
        }, 350);
        repliedTo.text_available = row.parent_text != null;
        if (!repliedTo.text_available) repliedTo.text = null;
        return {
          direction: String(row.replier_user_id) === participantIds[0] ? "a_replied_to_b" : "b_replied_to_a",
          source_message_available: message.text_available,
          target_message_available: repliedTo.text_available,
          message,
          replied_to: repliedTo,
        };
      });
      const total = Number(stats?.total_direct_replies || 0);
      const journalState = await db.prepare(
        "SELECT started_at::text AS started_at FROM participant_interaction_journal_state WHERE chat_id = ?"
      ).bind(chatId).first();
      const activity = await db.prepare(
        "WITH journal AS (" +
        "SELECT started_at FROM participant_interaction_journal_state WHERE chat_id = ?" +
        "), context AS (" +
        "SELECT COALESCE((SELECT message_date FROM messages WHERE chat_id = ? AND message_id = ?), NOW()) AS as_of" +
        "), windows AS (" +
        "SELECT bucket.window_index, " +
        "context.as_of - ((bucket.window_index + 1) * INTERVAL '30 days') AS nominal_start, " +
        "context.as_of - (bucket.window_index * INTERVAL '30 days') AS period_end, " +
        "GREATEST(context.as_of - ((bucket.window_index + 1) * INTERVAL '30 days'), journal.started_at) AS period_start, " +
        "journal.started_at " +
        "FROM journal CROSS JOIN context CROSS JOIN generate_series(0, 5) AS bucket(window_index) " +
        "WHERE context.as_of > journal.started_at " +
        "AND context.as_of - (bucket.window_index * INTERVAL '30 days') > journal.started_at" +
        "), interactions AS (" +
        "SELECT event.actor_user_id, event.target_user_id, event.occurred_at " +
        "FROM participant_interaction_events AS event " +
        "WHERE event.chat_id = ? AND event.source_message_id < ? " +
        "AND ((event.actor_user_id = ? AND event.target_user_id = ?) " +
        "OR (event.actor_user_id = ? AND event.target_user_id = ?)) " +
        "AND event.occurred_at >= (SELECT started_at FROM journal) " +
        "AND event.occurred_at < (SELECT as_of FROM context) " +
        "AND NOT EXISTS (SELECT 1 FROM blocked_users AS blocked " +
        "WHERE blocked.user_id IN (event.actor_user_id, event.target_user_id))" +
        ") " +
        "SELECT windows.window_index, windows.period_start::text AS period_start, " +
        "windows.period_end::text AS period_end, windows.started_at::text AS journal_started_at, " +
        "(windows.period_start > windows.nominal_start) AS partial_window, " +
        "COUNT(interactions.occurred_at)::integer AS total_direct_replies, " +
        "COUNT(*) FILTER (WHERE interactions.actor_user_id = ?)::integer AS a_replied_to_b, " +
        "COUNT(*) FILTER (WHERE interactions.actor_user_id = ?)::integer AS b_replied_to_a " +
        "FROM windows LEFT JOIN interactions ON interactions.occurred_at >= windows.period_start " +
        "AND interactions.occurred_at < windows.period_end " +
        "GROUP BY windows.window_index, windows.period_start, windows.period_end, windows.started_at, windows.nominal_start " +
        "ORDER BY windows.window_index DESC"
      ).bind(
        chatId, chatId, currentMessageId ?? Number.MAX_SAFE_INTEGER,
        chatId, messageBoundary, participantIds[0], participantIds[1], participantIds[1], participantIds[0],
        participantIds[0], participantIds[1],
      ).all();
      const activityWindows = (activity.results || []).map(row => ({
        from: row.period_start,
        to: row.period_end,
        partial: row.partial_window === true,
        a_replied_to_b: Number(row.a_replied_to_b || 0),
        b_replied_to_a: Number(row.b_replied_to_a || 0),
        total: Number(row.total_direct_replies || 0),
      }));
      const journalStartedAt = journalState?.started_at ?? null;

      return {
        found: true,
        participants: {
          a: {
            name: [participantA.first_name, participantA.last_name].filter(Boolean).join(" ") || "Участник",
            username: participantA.username ? "@" + participantA.username : null,
          },
          b: {
            name: [participantB.first_name, participantB.last_name].filter(Boolean).join(" ") || "Участник",
            username: participantB.username ? "@" + participantB.username : null,
          },
        },
        direct_reply_counts: {
          a_replied_to_b: Number(stats?.a_replied_to_b || 0),
          b_replied_to_a: Number(stats?.b_replied_to_a || 0),
          total,
        },
        returned_examples: interactionExamples.length,
        examples: interactionExamples,
        journal_started_at: journalStartedAt,
        activity_by_30_day_window: activityWindows,
        scope: "Только прямые Telegram-ответы между этими двумя авторами в текущей разрешённой группе, зарегистрированные в пределах срока наблюдения этой группы. Текст сообщений в журнал не копируется.",
        interpretation_note: "Журнал хранит только метаданные явных reply-связей и переживает обычное удаление сообщений по retention; тексты примеров доступны лишь пока исходные сообщения остаются в истории. Старые связи до включения журнала или до авторизации группы не импортируются. Это не охватывает упоминания, обычные сообщения без reply и другие формы общения; нулевой счётчик не доказывает, что люди никогда не общались. Количество ответов само по себе не доказывает дружбу, близость, конфликт, симпатию или личные чувства. Не делай таких выводов без дополнительного прямого контекста.",
        activity_note: "activity_by_30_day_window содержит точное число зарегистрированных прямых ответов в каждом наблюдаемом 30-дневном интервале. Первый интервал может быть неполным; периоды до journal_started_at отсутствуют и не считаются нулевыми. Счётчики не нормализованы по числу активных дней и не доказывают изменение личного отношения.",
        sample_note: total > interactionExamples.length
          ? "Приведены до пяти ранних и пяти поздних событий; общий счётчик точен для наблюдавшихся и сохранённых метаданных reply-связей."
          : "Показаны все найденные события в пределах долговременного журнала; текст может быть недоступен после retention.",
      };
    }

    if (name === "get_chat_participant_profile") {
      const searchTerm = normalizeParticipantSearchTerm(args.participant);
      const includeOpinions = args.include_third_party_opinions === true;
      const messageBoundary = currentMessageId ?? Number.MAX_SAFE_INTEGER;
      const rows = await findChatParticipantCandidates(db, chatId, messageBoundary, searchTerm, limits.participantProfileCandidateLimit);

      if (!rows.length) {
        return {
          found: false,
          search: searchTerm,
          note: "В сохранённой истории текущей группы не найден однозначный участник с таким username или именем.",
        };
      }
      const publicMatches = rows.map(row => ({
        name: [row.first_name, row.last_name].filter(Boolean).join(" ") || "Участник",
        username: row.username ? "@" + row.username : null,
        message_count: Number(row.message_count || 0),
        last_message_at: row.last_message_at,
      }));
      if (rows.length > 1) {
        return {
          found: true,
          ambiguous: true,
          search: searchTerm,
          matches: publicMatches,
          truncated: rows.length === limits.participantProfileCandidateLimit,
          note: "Найдено несколько участников. Не выбирай профиль самостоятельно; уточни, кого именно имеет в виду собеседник.",
        };
      }

      const row = rows[0];
      // Read the profile separately with a strict as-of boundary. Participant
      // discovery may come from retained messages even when their profile was
      // synthesized later; that later revision must not leak into this answer.
      const profileRow = await db.prepare(
        "SELECT profile, revision, analyzed_through_message_id::text AS analyzed_through_message_id, " +
        "updated_at::text AS profile_updated_at FROM participant_profiles " +
        "WHERE chat_id = ? AND user_id = ? " +
        "AND (analyzed_through_message_id IS NULL OR analyzed_through_message_id < ?)"
      ).bind(chatId, row.user_id, messageBoundary).first();
      const rawProfile = profileRow?.profile && typeof profileRow.profile === "object" && !Array.isArray(profileRow.profile)
        ? profileRow.profile
        : {};
      const categories = [
        "self_reported", "interests", "communication_style", "values",
        "observed_behaviors", "personality_traits",
      ];
      const profileFacts = profileFactsForAgent(rawProfile, categories);
      const result = {
        found: true,
        ambiguous: false,
        participant: {
          name: publicMatches[0].name,
          username: publicMatches[0].username,
          message_count: publicMatches[0].message_count,
          last_message_at: row.last_message_at,
        },
        profile_available: Boolean(profileRow?.profile),
        profile_revision: profileRow?.revision == null ? null : Number(profileRow.revision),
        profile_updated_at: profileRow?.profile_updated_at || null,
        analyzed_through_message_id: profileRow?.analyzed_through_message_id || null,
        facts: profileFacts.facts,
        fact_counts: profileFacts.counts,
        note: "Это сохранённая, пересматриваемая сводка по доступным сообщениям, а не полный архив и не окончательная характеристика человека. Возвращены до четырёх последних фактов каждой категории; fact_counts показывает полное число сохранённых фактов. Профиль может пережить удаление старых сообщений по политике хранения, поэтому исходные message ID нужно проверять через get_chat_message_contexts; если сообщение не найдено, обозначь источник как недоступный и не восстанавливай его по догадке.",
      };

      if (includeOpinions) {
        const opinions = Array.isArray(rawProfile.third_party_opinions)
          ? rawProfile.third_party_opinions.slice(-5)
          : [];
        const authorIds = [...new Set(opinions
          .map(opinion => String(opinion?.by_user_id || ""))
          .filter(id => /^\d{1,19}$/u.test(id)))];
        const authors = authorIds.length
          ? (await db.prepare(
              "SELECT user_id::text AS user_id, username, first_name, last_name FROM users " +
              "WHERE user_id = ANY(?::bigint[]) " +
              "AND NOT EXISTS (SELECT 1 FROM blocked_users AS blocked WHERE blocked.user_id = users.user_id)"
            ).bind(authorIds).all()).results || []
          : [];
        const authorById = new Map(authors.map(author => [String(author.user_id), author]));
        result.third_party_opinions = opinions.flatMap(opinion => {
          const author = authorById.get(String(opinion?.by_user_id || ""));
          const text = String(opinion?.text || "").trim().slice(0, 240);
          if (!author || !text) return [];
          return [{
            text,
            author: authorName({ ...author, sender_type: "user" }),
            status: "unverified_opinion",
            source_message_count: Array.isArray(opinion.source_message_ids) ? opinion.source_message_ids.length : 0,
            source_message_ids: Array.isArray(opinion.source_message_ids)
              ? [...new Set(opinion.source_message_ids.map(String).filter(id => /^\d{1,19}$/u.test(id)))].slice(-3)
              : [],
          }];
        });
        result.third_party_opinion_count = result.third_party_opinions.length;
        result.opinion_note = "Это только чужие непроверенные мнения с установленным автором, а не факты о человеке. Показаны до пяти последних доступных мнений; число отражает только мнения, авторы которых доступны и не заблокированы. Представляй их как мнения конкретных участников.";
      }
      return result;
    }

    if (name === "count_chat_participants") {
      const queries = normalizeQueries(args.queries ?? args.query, limits.searchMaxQueries, limits.searchQueryMaxCharacters);
      const params = [chatId, currentMessageId ?? Number.MAX_SAFE_INTEGER];
      const predicate = textPredicates(queries, params);
      const row = await db.prepare(
        "SELECT COUNT(DISTINCT m.user_id)::integer AS participant_count, COUNT(*)::integer AS matched_message_count " +
        "FROM messages AS m WHERE m.chat_id = ? AND m.message_id < ? AND m.sender_type = 'user' " +
        "AND m.user_id IS NOT NULL AND " + predicate
      ).bind(...params).first();
      return { queries, participant_count: Number(row?.participant_count || 0), matched_message_count: Number(row?.matched_message_count || 0), scope: "только сообщения текущей группы, совпавшие с указанными поисковыми фразами" };
    }

    if (name === "get_selected_topic_sources") {
      if (!safeTopicSourceIds.length) {
        return {
          source_count: 0,
          source_coverage: applyTopicSourceLimit(summarizeTopicSourceCoverage(allTopicSourceIds, [])),
          coverage_note: allTopicSourceIds.length
            ? "Все исходные ID исключены текущим лимитом лаборатории."
            : "У выбранной темы нет сохранённых исходных message ID.",
          messages: [],
        };
      }
      const result = await db.prepare(
        "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, " +
        "u.username, u.first_name, u.last_name " +
        "FROM unnest(?::bigint[]) WITH ORDINALITY AS selected(message_id, ordinal) " +
        "JOIN messages AS m ON m.chat_id = ? AND m.message_id = selected.message_id AND m.message_id < ? " +
        "LEFT JOIN users AS u ON u.user_id = m.user_id " +
        "WHERE m.text IS NOT NULL AND BTRIM(m.text) <> '' " +
        "ORDER BY selected.ordinal"
      ).bind(safeTopicSourceIds, chatId, currentMessageId ?? Number.MAX_SAFE_INTEGER).all();
      const rows = result.results || [];
      const fullCoverage = await loadTopicSourceCoverage(db, chatId, allTopicSourceIds, currentMessageId);
      const messages = rows.map(row => formatMessage(row, limits.selectedTopicSourceMessageCharacters));
      return {
        source_count: messages.length,
        source_coverage: applyTopicSourceLimit(fullCoverage),
        coverage_note: omittedTopicSourceIds.length
          ? "Часть исходных source_ids каталога исключена настраиваемым лимитом лаборатории. Выборка неполная; не делай выводов о пропущенных источниках."
          : "Проверены только отобранные source_ids каталога. Даже при полной доступности этого списка он не гарантирует полный перечень всей дискуссии.",
        messages,
      };
    }

    if (name === "search_selected_topic_messages" || name === "count_selected_topic_participants") {
      const queries = normalizeQueries(args.queries, limits.searchMaxQueries, limits.searchQueryMaxCharacters);
      const sourceCoverage = applyTopicSourceLimit(await loadTopicSourceCoverage(
        db, chatId, allTopicSourceIds, currentMessageId,
      ));
      if (!safeTopicSourceIds.length) {
        return name === "count_selected_topic_participants"
          ? {
            queries,
            participant_count: 0,
            matched_message_count: 0,
            source_coverage: sourceCoverage,
            scope: "нет доступных исходных ID выбранной темы",
          }
          : {
            queries,
            returned_messages: 0,
            total_matching_messages: 0,
            source_coverage: sourceCoverage,
            messages: [],
          };
      }
      const params = [safeTopicSourceIds, chatId, currentMessageId ?? Number.MAX_SAFE_INTEGER];
      const predicate = textPredicates(queries, params);
      if (name === "count_selected_topic_participants") {
        const row = await db.prepare(
          "SELECT COUNT(DISTINCT m.user_id)::integer AS participant_count, COUNT(*)::integer AS matched_message_count " +
          "FROM unnest(?::bigint[]) WITH ORDINALITY AS selected(message_id, ordinal) " +
          "JOIN messages AS m ON m.chat_id = ? AND m.message_id = selected.message_id AND m.message_id < ? " +
          "WHERE m.sender_type = 'user' AND m.user_id IS NOT NULL AND m.text IS NOT NULL AND BTRIM(m.text) <> '' AND " + predicate
        ).bind(...params).first();
        return {
          queries,
          participant_count: Number(row?.participant_count || 0),
          matched_message_count: Number(row?.matched_message_count || 0),
          source_coverage: sourceCoverage,
          scope: "только сообщения из source_ids выбранной темы, совпавшие с поисковыми фразами; это не полный подсчёт участников всей темы",
        };
      }
      const rows = await db.prepare(
        "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, " +
        "u.username, u.first_name, u.last_name, COUNT(*) OVER()::integer AS total_matches " +
        "FROM unnest(?::bigint[]) WITH ORDINALITY AS selected(message_id, ordinal) " +
        "JOIN messages AS m ON m.chat_id = ? AND m.message_id = selected.message_id AND m.message_id < ? " +
        "LEFT JOIN users AS u ON u.user_id = m.user_id " +
        "WHERE m.text IS NOT NULL AND BTRIM(m.text) <> '' AND " + predicate +
        " ORDER BY selected.ordinal ASC LIMIT ?"
      ).bind(...params, safeLimit(args.limit, limits.selectedTopicSearchResultLimit, limits.selectedTopicSearchResultLimit)).all();
      const messages = (rows.results || []).map(row => formatMessage(row, limits.selectedTopicSourceMessageCharacters));
      return {
        queries,
        returned_messages: messages.length,
        total_matching_messages: Number(rows.results?.[0]?.total_matches || 0),
        source_coverage: sourceCoverage,
        messages,
      };
    }

    throw new Error("Неизвестный инструмент.");
  }

  return { tools, execute };
}

export { normalizeQueries };
