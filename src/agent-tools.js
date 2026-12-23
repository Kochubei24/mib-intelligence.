function authorName(row) {
  if (row.sender_type === "bot") return "MIB";
  if (row.username) return "@" + row.username;
  return [row.first_name, row.last_name].filter(Boolean).join(" ") || "Участник";
}

function formatMessage(row) {
  const date = row.message_date ? new Date(row.message_date) : null;
  return {
    message_id: String(row.message_id),
    date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
    author: authorName(row),
    text: String(row.text || "").slice(0, 500),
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

function normalizeQueries(value) {
  const raw = Array.isArray(value) ? value : [value];
  const queries = [...new Set(raw.map(item => String(item || "").trim().slice(0, 100)).filter(item => item.length >= 2))].slice(0, 5);
  if (!queries.length) throw new Error("Укажи хотя бы одну поисковую фразу длиной от двух символов.");
  return queries;
}

function textPredicates(queries, params) {
  const clauses = queries.map(query => {
    params.push(query);
    return "strpos(lower(COALESCE(m.text, '')), lower(?)) > 0";
  });
  return "(" + clauses.join(" OR ") + ")";
}

export function createChatAgentTools({ db, chatId, currentMessageId, analysisJobId = null, topicSourceIds = [] }) {
  const tools = [

    {
      name: "read_chat_history_page",
      description: "Прочитать одну страницу исходной переписки текущей разрешённой группы. Первая страница начинается с последних сообщений до текущего запроса; при has_more=true передай next_before_message_id в before_message_id следующего вызова, чтобы продолжить чтение более ранних сообщений. Результат всегда возвращается в хронологическом порядке. Используй для последовательного изучения разговора, хронологии и контекста; для поиска конкретных слов используй search_chat_messages. В режиме выбранной темы не смешивай общую историю с сохранённой выборкой темы.",
      parameters: {
        type: "object",
        properties: {
          before_message_id: { type: "integer", minimum: 1, description: "Курсор next_before_message_id из предыдущей страницы. Не указывай для первой страницы." },
          author: { type: "string", minLength: 2, maxLength: 80, description: "Необязательное имя или username автора, включая или без @." },
          limit: { type: "integer", minimum: 1, maximum: 10, description: "Количество сообщений на странице; по умолчанию 8." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "search_chat_messages",
      description: "Найти сообщения текущей разрешённой группы по буквальной поисковой фразе. Этот инструмент ищет в общей сохранённой истории до текущего запроса, а не только внутри выбранной темы. Возвращает найденные сообщения в хронологическом порядке.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 2, maxLength: 100, description: "Короткая буквальная фраза или характерные слова из обсуждения." },
          author: { type: "string", minLength: 2, maxLength: 80, description: "Необязательное имя или username автора." },
          limit: { type: "integer", minimum: 1, maximum: 15, description: "Максимум результатов; по умолчанию 12." },
          before_message_id: { type: "integer", minimum: 1, description: "Необязательная верхняя граница Telegram message_id." },
          after_message_id: { type: "integer", minimum: 1, description: "Необязательная нижняя граница Telegram message_id." },
        },
        required: ["query"],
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
          queries: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", minLength: 2, maxLength: 100 } },
        },
        required: ["queries"],
        additionalProperties: false,
      },
    },
  ];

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
            queries: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", minLength: 2, maxLength: 100 } },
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
            queries: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", minLength: 2, maxLength: 100 } },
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
    if (name === "read_chat_history_page") {
      const limit = safeLimit(args.limit, 8, 10);
      const currentBoundary = currentMessageId == null
        ? String(Number.MAX_SAFE_INTEGER)
        : safeMessageId(currentMessageId);
      const suppliedCursor = args.before_message_id == null
        ? null
        : safeMessageId(args.before_message_id);

      if (suppliedCursor != null && Number(suppliedCursor) >= Number(currentBoundary)) {
        throw new Error("Курсор должен указывать на сообщение раньше текущего запроса.");
      }

      const beforeMessageId = suppliedCursor || currentBoundary;
      const params = [chatId, beforeMessageId];
      let where = "m.chat_id = ? AND m.message_id < ? AND m.text IS NOT NULL";

      if (args.author != null && String(args.author).trim()) {
        const author = String(args.author).trim().slice(0, 80).replace(/^@+/, "");
        if (author.length < 2) throw new Error("Имя автора слишком короткое.");
        params.push(author);
        where += " AND strpos(lower(CONCAT_WS(' ', u.username, u.first_name, u.last_name)), lower(?)) > 0";
      }

      const result = await db.prepare(
        "SELECT m.message_id, m.message_date, m.text, m.sender_type, m.reply_to_message_id, " +
        "u.username, u.first_name, u.last_name " +
        "FROM messages AS m LEFT JOIN users AS u ON u.user_id = m.user_id " +
        "WHERE " + where +
        " ORDER BY m.message_id DESC LIMIT ?"
      ).bind(...params, limit + 1).all();

      const fetched = result.results || [];
      const hasMore = fetched.length > limit;
      const pageRows = fetched.slice(0, limit);
      const nextBeforeMessageId = hasMore && pageRows.length
        ? String(pageRows[pageRows.length - 1].message_id)
        : null;

      return {
        scope: "сохранённая история только текущей разрешённой группы до текущего запроса",
        returned_messages: pageRows.length,
        has_more: hasMore,
        next_before_message_id: nextBeforeMessageId,
        messages: pageRows.reverse().map(formatMessage),
      };
    }

    if (name === "search_chat_messages") {
      const query = String(args.query || "").trim().slice(0, 100);
      if (query.length < 2) throw new Error("Поисковая фраза слишком короткая.");
      const params = [chatId, currentMessageId ?? Number.MAX_SAFE_INTEGER, query];
      let where = "m.chat_id = ? AND m.message_id < ? AND m.text IS NOT NULL AND strpos(lower(m.text), lower(?)) > 0";
      if (args.author != null && String(args.author).trim()) {
        params.push(String(args.author).trim().slice(0, 80));
        where += " AND strpos(lower(CONCAT_WS(' ', u.username, u.first_name, u.last_name)), lower(?)) > 0";
      }
      if (args.before_message_id != null) {
        params.push(safeMessageId(args.before_message_id));
        where += " AND m.message_id < ?";
      }
      if (args.after_message_id != null) {
        params.push(safeMessageId(args.after_message_id));
        where += " AND m.message_id > ?";
      }
      const rows = await selectRows(where, params, safeLimit(args.limit, 12, 15), "DESC");
      return { query, returned_messages: rows.length, messages: rows };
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
      const before = (beforeResult.results || []).reverse().map(formatMessage);
      const target = (targetResult.results || []).map(formatMessage);
      const after = (afterResult.results || []).map(formatMessage);
      return { found: target.length > 0, scope: selectedOnly ? "только сохранённый набор ID выбранного анализа" : "общая сохранённая история текущей группы", messages: [...before, ...target, ...after] };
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
