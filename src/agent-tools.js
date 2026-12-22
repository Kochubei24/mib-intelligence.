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

function normalizeMessageIds(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 15) {
    throw new Error("Укажи от одного до 15 идентификаторов сообщений.");
  }
  return [...new Set(value.map(safeMessageId))];
}

function normalizeQueries(value) {
  const raw = Array.isArray(value) ? value : [value];
  const queries = [...new Set(raw.map(item => String(item || "").trim().slice(0, 100)).filter(item => item.length >= 2))].slice(0, 8);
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

function textPredicates(queries, params) {
  const clauses = queries.map(query => {
    params.push(query);
    return "strpos(lower(COALESCE(m.text, '')), lower(?)) > 0";
  });
  return "(" + clauses.join(" OR ") + ")";
}

async function findChatParticipantCandidates(db, chatId, messageBoundary, searchTerm) {
  const result = await db.prepare(
    "WITH participant_ids AS (" +
    "SELECT user_id FROM messages WHERE chat_id = ? AND sender_type = 'user' " +
    "AND user_id IS NOT NULL AND message_id < ? " +
    "UNION " +
    "SELECT user_id FROM participant_profiles WHERE chat_id = ? " +
    "AND (analyzed_through_message_id IS NULL OR analyzed_through_message_id < ?)" +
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
    "COUNT(DISTINCT m.message_id) DESC LIMIT 6"
  ).bind(
    chatId, messageBoundary, chatId, messageBoundary,
    chatId, messageBoundary,
    searchTerm, searchTerm, searchTerm, searchTerm
  ).all();
  return result.results || [];
}

export function createChatAgentTools({ db, chatId, currentMessageId, analysisJobId = null, topicSourceIds = [] }) {
  const tools = [
    {
      name: "search_chat_messages",
      description: "Искать в общей сохранённой истории текущей разрешённой группы по нескольким буквальным фразам за один вызов. Если фраза встречается не более 30 раз, возвращает все совпадения; если чаще — ранние, центральные и поздние совпадения. Сообщения идут в хронологическом порядке и содержат короткие фрагменты текста. Для получения полного текста важных совпадений и соседних реплик используй get_chat_message_context.",
      parameters: {
        type: "object",
        properties: {
          queries: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 2, maxLength: 100 }, description: "До восьми коротких буквальных фраз для разных аспектов вопроса; например бот, помощник, API, токены, нейросеть." },
          aspect_ids: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1, maxLength: 80 }, description: "Необязательные ID аспектов в том же порядке, что и queries. Для точной привязки дополнительного поиска." },
          query: { type: "string", minLength: 2, maxLength: 100, description: "Одна поисковая фраза для совместимости с прежними вызовами; предпочитай queries." },
          author: { type: "string", minLength: 2, maxLength: 80, description: "Необязательное имя или username автора." },
          per_side_limit: { type: "integer", minimum: 1, maximum: 2, description: "Сколько старейших и новейших совпадений вернуть для каждой фразы; по умолчанию 2 с каждого края." },
          limit: { type: "integer", minimum: 1, maximum: 15, description: "Устаревший лимит; для совместимости ограничивается двумя сообщениями с каждого края." },
          before_message_id: { type: "integer", minimum: 1, description: "Необязательная верхняя граница Telegram message_id." },
          after_message_id: { type: "integer", minimum: 1, description: "Необязательная нижняя граница Telegram message_id." },
        },
        required: ["queries"],
        additionalProperties: false,
      },
    },
    {
      name: "get_chat_message_contexts",
      description: "Пакетно получить до 15 найденных сообщений из общей истории текущей группы (до 500 символов на сообщение). Результат помечает text_truncated для длинных сообщений. Чтобы проверить полную исходную реплику длиной до 4096 символов, открой её через get_chat_message_context с before_count=0 и after_count=0.",
      parameters: {
        type: "object",
        properties: {
          message_ids: {
            type: "array",
            minItems: 1,
            maxItems: 15,
            items: { type: "integer", minimum: 1 },
            description: "От 1 до 15 точных Telegram message_id, полученных из результатов поиска.",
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
          before_count: { type: "integer", minimum: 0, maximum: 5 },
          after_count: { type: "integer", minimum: 0, maximum: 5 },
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
          queries: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 2, maxLength: 100 } },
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
        description: "Проверить прямые ответы между двумя участниками текущей группы. Возвращает точное число сохранённых Telegram-ответов в каждом направлении и выборку ранних/поздних примеров. Это только явные reply-связи в сохранённой истории: они не доказывают дружбу, близость, конфликт или личные чувства. Для понимания смысла проверяй исходные сообщения.",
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
        description: "Получить сообщение и соседние реплики, только если они принадлежат набору исходных message ID выбранного анализа. Используй для проверки хронологии и автора внутри выбранного обсуждения.",
        parameters: {
          type: "object",
          properties: {
            message_id: { type: "integer", minimum: 1 },
            before_count: { type: "integer", minimum: 0, maximum: 5 },
            after_count: { type: "integer", minimum: 0, maximum: 5 },
          },
          required: ["message_id"],
          additionalProperties: false,
        },
      },
      {
        name: "get_selected_topic_sources",
        description: "Получить исходные сообщения, которые были непосредственно привязаны к выбранной теме при анализе истории. Это доказательные примеры, но не обязательно полный перечень сообщений темы.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        name: "search_selected_topic_messages",
        description: "Искать буквальные фразы среди message ID, сохранённых для выбранного задания анализа. Это набор исходных сообщений задания; содержание сообщений берётся из доступной текущей истории.",
        parameters: {
          type: "object",
          properties: {
            queries: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 2, maxLength: 100 } },
            limit: { type: "integer", minimum: 1, maximum: 15 },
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
            queries: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 2, maxLength: 100 } },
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
      const queries = normalizeQueries(args.queries ?? args.query);
      const perSideLimit = safeLimit(args.per_side_limit ?? args.limit, 2, 2);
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

      // A literal search used to return only the newest N hits. That hid the
      // original setup message whenever a topic continued much later. Rank
      // every phrase from both ends of the timeline, then merge duplicate IDs.
      const result = await db.prepare(
        "WITH search_terms AS (" +
        "SELECT query, ordinal FROM unnest(?::text[]) WITH ORDINALITY AS term(query, ordinal)" +
        "), ranked_matches AS (" +
        "SELECT terms.query AS search_query, terms.ordinal AS search_ordinal, " +
        "m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, " +
        "u.username, u.first_name, u.last_name, " +
        "COUNT(*) OVER (PARTITION BY terms.ordinal)::integer AS matched_count, " +
        "ROW_NUMBER() OVER (PARTITION BY terms.ordinal ORDER BY m.message_id ASC) AS oldest_rank, " +
        "ROW_NUMBER() OVER (PARTITION BY terms.ordinal ORDER BY m.message_id DESC) AS newest_rank " +
        "FROM search_terms AS terms " +
        "JOIN messages AS m ON m.chat_id = ? AND m.message_id < ? AND m.text IS NOT NULL " +
        "AND strpos(lower(m.text), lower(terms.query)) > 0 " +
        "LEFT JOIN users AS u ON u.user_id = m.user_id " +
        "WHERE 1 = 1" + filters +
        ") " +
        "SELECT * FROM ranked_matches " +
        "WHERE matched_count <= 30 OR oldest_rank <= ? OR newest_rank <= ? " +
        "OR oldest_rank IN (FLOOR((matched_count + 1)::numeric / 2)::integer, CEIL((matched_count + 1)::numeric / 2)::integer) " +
        "ORDER BY search_ordinal ASC, message_id ASC"
      ).bind(...params, perSideLimit, perSideLimit).all();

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
      const baseBudget = Math.floor(35 / queries.length);
      const remainderBudget = 35 % queries.length;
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

        const selectedIndexes = new Set();
        for (let sampleIndex = 0; sampleIndex < budget; sampleIndex++) {
          const index = budget === 1
            ? Math.floor((candidates.length - 1) / 2)
            : Math.round(sampleIndex * (candidates.length - 1) / (budget - 1));
          selectedIndexes.add(index);
        }
        sampledCandidatesByQuery.push(
          [...selectedIndexes].sort((left, right) => left - right).map(index => candidates[index])
        );
        remainingCandidatesByQuery.push(
          candidates.filter((_candidate, index) => !selectedIndexes.has(index))
        );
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
              if (!queryResult.returned_message_ids.includes(id)) {
                queryResult.returned_message_ids.push(id);
              }
              continue;
            }
            if (messagesById.size >= 35) continue;

            // Keep a short search excerpt; selected IDs can be expanded with a
            // context tool before an agent treats them as evidence.
            const message = formatMessage(row, 120);
            messagesById.set(id, {
              message_id: message.message_id,
              author: message.author,
              text: message.text,
              reply_to_message_id: message.reply_to_message_id,
              matched_queries: [row.search_query],
            });
            queryResult.returned_message_ids.push(id);
          }
        }
      };

      consumeCandidateQueues(sampledCandidatesByQuery);
      // Overlapping search phrases may have selected the same message. Use
      // leftover candidates to fill the unused slots without losing fairness
      // in the first pass.
      if (messagesById.size < 35) consumeCandidateQueues(remainingCandidatesByQuery);
      const messages = [...messagesById.values()]
        .sort((left, right) => Number(left.message_id) - Number(right.message_id));
      return {
        query_results: queryResults,
        returned_messages: messages.length,
        messages,
      };
    }

    if (name === "get_chat_message_contexts") {
      const messageIds = normalizeMessageIds(args.message_ids);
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
        messages: rows.map(row => formatMessage(row, 500)),
      };
    }

    if (name === "get_chat_message_context" || name === "get_selected_topic_message_context") {
      const messageId = safeMessageId(args.message_id);
      const beforeCount = Math.max(0, Math.min(5, Number(args.before_count ?? 3) || 0));
      const afterCount = Math.max(0, Math.min(5, Number(args.after_count ?? 3) || 0));
      const selectedOnly = name === "get_selected_topic_message_context";
      if (selectedOnly && !analysisJobId) throw new Error("Нет активной сессии анализа выбранной темы.");
      const snapshotFilter = selectedOnly
        ? " AND EXISTS (SELECT 1 FROM history_analysis_job_messages AS jm WHERE jm.job_id = ? AND jm.chat_id = m.chat_id AND jm.message_id = m.message_id)"
        : "";
      const makeParams = boundary => selectedOnly
        ? [chatId, boundary, currentMessageId ?? Number.MAX_SAFE_INTEGER, analysisJobId]
        : [chatId, boundary, currentMessageId ?? Number.MAX_SAFE_INTEGER];
      const [targetResult, beforeResult, afterResult] = await Promise.all([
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
      ]);
      const before = (beforeResult.results || []).reverse().map(row => formatMessage(row, 350));
      const target = (targetResult.results || []).map(row => formatMessage(row, 4096));
      const after = (afterResult.results || []).map(row => formatMessage(row, 350));
      return { found: target.length > 0, scope: selectedOnly ? "только сохранённый набор ID выбранного анализа" : "общая сохранённая история текущей группы", messages: [...before, ...target, ...after] };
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
        "SELECT m.message_id, m.message_date, m.text, m.user_id::text AS replier_user_id, " +
        "m.reply_to_message_id, parent.message_id AS parent_message_id, " +
        "parent.message_date AS parent_message_date, parent.text AS parent_text, " +
        "parent.user_id::text AS parent_user_id " +
        "FROM messages AS m " +
        "JOIN messages AS parent ON parent.chat_id = m.chat_id AND parent.message_id = m.reply_to_message_id " +
        "WHERE m.chat_id = ? AND m.sender_type = 'user' AND parent.sender_type = 'user' " +
        "AND m.message_id < ? AND parent.message_id < ? AND m.user_id <> parent.user_id " +
        "AND NOT EXISTS (SELECT 1 FROM blocked_users AS blocked WHERE blocked.user_id IN (m.user_id, parent.user_id)) " +
        "AND ((m.user_id = ? AND parent.user_id = ?) OR (m.user_id = ? AND parent.user_id = ?))" +
        ") ";
      const pairParams = [
        chatId, messageBoundary, messageBoundary,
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
        "SELECT ranked.*, " +
        "replier.username AS replier_username, replier.first_name AS replier_first_name, replier.last_name AS replier_last_name, " +
        "parent_author.username AS parent_username, parent_author.first_name AS parent_first_name, parent_author.last_name AS parent_last_name " +
        "FROM ranked " +
        "LEFT JOIN users AS replier ON replier.user_id::text = ranked.replier_user_id " +
        "LEFT JOIN users AS parent_author ON parent_author.user_id::text = ranked.parent_user_id " +
        "WHERE oldest_rank <= 5 OR newest_rank <= 5 " +
        "ORDER BY message_date ASC, message_id ASC"
      ).bind(...pairParams).all();
      const interactionExamples = (examples.results || []).map(row => ({
        direction: String(row.replier_user_id) === participantIds[0] ? "a_replied_to_b" : "b_replied_to_a",
        message: formatMessage({
          message_id: row.message_id,
          message_date: row.message_date,
          text: row.text,
          sender_type: "user",
          username: row.replier_username,
          first_name: row.replier_first_name,
          last_name: row.replier_last_name,
          reply_to_message_id: row.reply_to_message_id,
        }, 350),
        replied_to: formatMessage({
          message_id: row.parent_message_id,
          message_date: row.parent_message_date,
          text: row.parent_text,
          sender_type: "user",
          username: row.parent_username,
          first_name: row.parent_first_name,
          last_name: row.parent_last_name,
        }, 350),
      }));
      const total = Number(stats?.total_direct_replies || 0);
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
        scope: "Только прямые Telegram-ответы между этими двумя авторами в сохранённых сообщениях текущей группы до текущего сообщения.",
        interpretation_note: "Это измерение явных reply-связей среди сообщений, которые ещё доступны в сохранённой истории, а не всех упоминаний или общения. Старые ответы могли быть удалены обычной политикой хранения; нулевое число не доказывает, что люди никогда не общались. Количество ответов само по себе не доказывает дружбу, близость, конфликт, симпатию или личные чувства. Не делай таких выводов без дополнительного прямого контекста.",
        sample_note: total > interactionExamples.length
          ? "Приведены до пяти ранних и пяти поздних примеров; общее число ответов точное для доступной сохранённой истории."
          : "Показаны все найденные прямые ответы в пределах доступной сохранённой истории.",
      };
    }

    if (name === "get_chat_participant_profile") {
      const searchTerm = normalizeParticipantSearchTerm(args.participant);
      const includeOpinions = args.include_third_party_opinions === true;
      const messageBoundary = currentMessageId ?? Number.MAX_SAFE_INTEGER;
      const matches = await db.prepare(
        "WITH participant_ids AS (" +
        "SELECT user_id FROM messages WHERE chat_id = ? AND sender_type = 'user' " +
        "AND user_id IS NOT NULL AND message_id < ? " +
        "UNION " +
        "SELECT user_id FROM participant_profiles WHERE chat_id = ? " +
        "AND (analyzed_through_message_id IS NULL OR analyzed_through_message_id < ?)" +
        ") " +
        "SELECT u.user_id::text AS user_id, u.username, u.first_name, u.last_name, " +
        "p.profile, p.revision, p.analyzed_through_message_id::text AS analyzed_through_message_id, " +
        "p.updated_at::text AS profile_updated_at, " +
        "COUNT(DISTINCT m.message_id)::integer AS message_count, MAX(m.message_date)::text AS last_message_at " +
        "FROM participant_ids AS candidate " +
        "JOIN users AS u ON u.user_id = candidate.user_id " +
        "LEFT JOIN participant_profiles AS p ON p.chat_id = ? AND p.user_id = u.user_id " +
        "LEFT JOIN messages AS m ON m.chat_id = ? AND m.user_id = u.user_id " +
        "AND m.sender_type = 'user' AND m.message_id < ? " +
        "WHERE NOT EXISTS (SELECT 1 FROM blocked_users AS blocked WHERE blocked.user_id = u.user_id) " +
        "AND (strpos(lower(COALESCE(u.username, '')), lower(?)) > 0 " +
        "OR strpos(lower(CONCAT_WS(' ', u.first_name, u.last_name)), lower(?)) > 0) " +
        "GROUP BY u.user_id, u.username, u.first_name, u.last_name, p.profile, p.revision, " +
        "p.analyzed_through_message_id, p.updated_at " +
        "ORDER BY CASE WHEN lower(COALESCE(u.username, '')) = lower(?) THEN 0 " +
        "WHEN lower(trim(CONCAT_WS(' ', u.first_name, u.last_name))) = lower(?) THEN 1 ELSE 2 END, " +
        "COUNT(DISTINCT m.message_id) DESC " +
        "LIMIT 6"
      ).bind(
        chatId, messageBoundary, chatId, messageBoundary,
        chatId, chatId, messageBoundary,
        searchTerm, searchTerm, searchTerm, searchTerm
      ).all();
      const rows = matches.results || [];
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
          truncated: rows.length === 6,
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
      const queries = normalizeQueries(args.queries ?? args.query);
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
      if (!topicSourceIds.length) return { source_count: 0, messages: [] };
      const result = await db.prepare(
        "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, u.username, u.first_name, u.last_name " +
        "FROM history_analysis_job_messages AS jm " +
        "JOIN messages AS m ON m.chat_id = jm.chat_id AND m.message_id = jm.message_id " +
        "LEFT JOIN users AS u ON u.user_id = m.user_id " +
        "WHERE jm.job_id = ? AND jm.chat_id = ? AND m.message_id = ANY(?::bigint[]) " +
        "ORDER BY jm.ordinal ASC"
      ).bind(analysisJobId, chatId, topicSourceIds).all();
      const messages = (result.results || []).map(formatMessage);
      return { source_count: messages.length, snapshot_message_count: null, coverage_note: "Это только исходные сообщения, привязанные к теме при генерации каталога; полный перечень обсуждения не гарантируется.", messages };
    }

    if (name === "search_selected_topic_messages" || name === "count_selected_topic_participants") {
      const queries = normalizeQueries(args.queries);
      const params = [analysisJobId, chatId];
      const predicate = textPredicates(queries, params);
      if (name === "count_selected_topic_participants") {
        const row = await db.prepare(
          "SELECT COUNT(DISTINCT m.user_id)::integer AS participant_count, COUNT(*)::integer AS matched_message_count " +
          "FROM history_analysis_job_messages AS jm " +
          "JOIN messages AS m ON m.chat_id = jm.chat_id AND m.message_id = jm.message_id " +
          "WHERE jm.job_id = ? AND jm.chat_id = ? AND m.sender_type = 'user' AND m.user_id IS NOT NULL AND " + predicate
        ).bind(...params).first();
        return { queries, participant_count: Number(row?.participant_count || 0), matched_message_count: Number(row?.matched_message_count || 0), scope: "точное число уникальных участников среди доступных сообщений из сохранённого набора ID, совпавших с поисковыми фразами; это не гарантированно полный подсчёт всей темы" };
      }
      const rows = await db.prepare(
        "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, " +
        "u.username, u.first_name, u.last_name, COUNT(*) OVER()::integer AS total_matches " +
        "FROM history_analysis_job_messages AS jm " +
        "JOIN messages AS m ON m.chat_id = jm.chat_id AND m.message_id = jm.message_id " +
        "LEFT JOIN users AS u ON u.user_id = m.user_id " +
        "WHERE jm.job_id = ? AND jm.chat_id = ? AND " + predicate +
        " ORDER BY jm.ordinal ASC LIMIT ?"
      ).bind(...params, safeLimit(args.limit, 12, 15)).all();
      const messages = (rows.results || []).map(formatMessage);
      return { queries, returned_messages: messages.length, total_matching_messages: Number(rows.results?.[0]?.total_matches || 0), messages };
    }

    throw new Error("Неизвестный инструмент.");
  }

  return { tools, execute };
}

export { normalizeQueries };
