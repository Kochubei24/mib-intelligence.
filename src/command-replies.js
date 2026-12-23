const ALLOWED_TAGS = new Set(["b","strong","i","em","u","ins","s","strike","del","code","pre"]);
const MAX_TEMPLATE_LENGTH = 3500;

const fixedReply = (label, description, template, variables = {}) => ({ label, description, variables: Object.keys(variables), defaults: { template, variables } });

export const COMMAND_REPLY_CATALOG = Object.freeze({
  help_text: {
    label: "Справка — /start и /help",
    description: "Основное приветствие и примеры общения в разрешённом чате.",
    variables: ["chat_title"],
    defaults: {
      template: "🖤 <b>MIB Intelligence</b>\n\nСо мной не нужно учить команды — просто обращайся ко мне обычными словами.\n\nНапример:\n• «Миб, что произошло за последние 6 часов?»\n• «Миб, сколько сообщений было за сутки?»\n• «Миб, кто сегодня был самым активным?»\n• «Миб, к чему мы пришли насчёт дирижаблей?»\n\nМожно также ответить на любое моё сообщение.",
      variables: { chat_title: "Название сообщества" },
    },
  },
  whoami: {
    label: "Идентификатор — /whoami",
    description: "Ответ с ID участника в личном чате или группе.",
    variables: ["user_id"],
    defaults: { template: "Твой Telegram ID: <code>{user_id}</code>", variables: { user_id: "123456789" } },
  },
  private_start_allowed: {
    label: "Личное приветствие — /start (доступ открыт)",
    description: "Ответ незаблокированному пользователю с разрешённым личным доступом.",
    variables: ["user_id"],
    defaults: { template: "Твой Telegram ID: <code>{user_id}</code>. Доступ к личному общению открыт. 🖤", variables: { user_id: "123456789" } },
  },
  private_start_unallowed: {
    label: "Личное приветствие — /start (доступ не открыт)",
    description: "Ответ пользователю, которому ещё не разрешено личное общение.",
    variables: ["user_id"],
    defaults: { template: "Привет! Мой Творец управляет доступом к личному общению. Твой Telegram ID: <code>{user_id}</code>. Передай его Творцу, чтобы он мог открыть тебе доступ. 🖤", variables: { user_id: "123456789" } },
  },
  private_help_allowed: {
    label: "Личная справка — /help (доступ открыт)",
    description: "Ответ на /help в личном чате с открытым доступом.",
    variables: ["user_id"],
    defaults: { template: "Твой Telegram ID: <code>{user_id}</code>. Доступ к личному общению открыт. 🖤", variables: { user_id: "123456789" } },
  },
  private_help_unallowed: {
    label: "Личная справка — /help (доступ не открыт)",
    description: "Ответ на /help в личном чате без открытого доступа.",
    variables: ["user_id"],
    defaults: { template: "Привет! Мой Творец управляет доступом к личному общению. Твой Telegram ID: <code>{user_id}</code>. Передай его Творцу, чтобы он мог открыть тебе доступ. 🖤", variables: { user_id: "123456789" } },
  },
  private_whoami_allowed: {
    label: "Личный ID — /whoami (доступ открыт)",
    description: "Ответ на /whoami в личном чате с открытым доступом.",
    variables: ["user_id"],
    defaults: { template: "Твой Telegram ID: <code>{user_id}</code>. Доступ к личному общению открыт. 🖤", variables: { user_id: "123456789" } },
  },
  private_whoami_unallowed: {
    label: "Личный ID — /whoami (доступ не открыт)",
    description: "Ответ на /whoami в личном чате без открытого доступа.",
    variables: ["user_id"],
    defaults: { template: "Привет! Мой Творец управляет доступом к личному общению. Твой Telegram ID: <code>{user_id}</code>. Передай его Творцу, чтобы он мог открыть тебе доступ. 🖤", variables: { user_id: "123456789" } },
  },
  chat_title_missing: fixedReply("Название группы отсутствует", "Название, которое используется, если Telegram не вернул заголовок сообщества.", "Без названия"),
  private_chat_title: fixedReply("Личный чат — название по умолчанию", "Значение для переменной названия чата, если Telegram не передал заголовок личного чата.", "Личный чат"),
  whoami_id_unavailable: fixedReply("ID участника не определён — /whoami", "Значение для /whoami, если в обновлении Telegram нет user ID отправителя.", "не определён"),
  authorize_success: {
    label: "Группа подключена — /authorize",
    description: "Подтверждение добавления группы в разрешённый список.",
    variables: ["chat_title", "chat_id"],
    defaults: { template: "🖤 Эта группа «{chat_title}» добавлена в список разрешённых. Теперь я могу здесь работать и сохранять историю.", variables: { chat_title: "MIB Community", chat_id: "-1001234567890" } },
  },
  revoke_success: {
    label: "Доступ отключён — /revoke",
    description: "Подтверждение отключения группы.",
    variables: ["chat_title", "chat_id"],
    defaults: { template: "Доступ для группы «{chat_title}» отключён. Новые сообщения больше не будут обрабатываться или сохраняться.", variables: { chat_title: "MIB Community", chat_id: "-1001234567890" } },
  },
  block_usage: fixedReply("Формат — /block", "Подсказка по формату команды блокировки.", "Формат: /block TELEGRAM_ID"),
  block_creator_protected: fixedReply("Защита Творца — /block", "Сообщение при попытке добавить Творца в чёрный список.", "Творца нельзя добавить в чёрный список."),
  block_success: fixedReply("Пользователь заблокирован — /block", "Подтверждение блокировки.", "Пользователь <code>{user_id}</code> добавлен в чёрный список. 🖤", {"user_id":"123456789"}),
  unblock_usage: fixedReply("Формат — /unblock", "Подсказка по формату команды разблокировки.", "Формат: /unblock TELEGRAM_ID"),
  unblock_success: fixedReply("Пользователь разблокирован — /unblock", "Подтверждение удаления из чёрного списка.", "Пользователь <code>{user_id}</code> удалён из чёрного списка. 🖤", {"user_id":"123456789"}),
  unblock_missing: fixedReply("Пользователь не найден — /unblock", "Ответ, если Telegram ID отсутствует в чёрном списке.", "Пользователь не найден в чёрном списке."),
  blocked_empty: fixedReply("Чёрный список пуст — /blocked", "Сообщение при отсутствии заблокированных пользователей.", "Чёрный список пока пуст. Добавить пользователя: /block TELEGRAM_ID."),
  blocked_heading: fixedReply("Заголовок чёрного списка — /blocked", "Заголовок динамического списка заблокированных пользователей.", "🖤 <b>Чёрный список MIB</b>"),
  blocked_footer: fixedReply("Подсказка чёрного списка — /blocked", "Подсказка в конце динамического списка.", "Удалить пользователя из списка: /unblock TELEGRAM_ID"),
  blocked_row: fixedReply("Строка чёрного списка — /blocked", "Формат одной записи в списке заблокированных участников.", "• <code>{user_id}</code> — с {blocked_at}", { "user_id": "123456789", "blocked_at": "2026-12-20 12:00:00" }),
  deliveries_empty: fixedReply("Очередь доставок пуста — /deliveries", "Ответ, когда нет заблокированных доставок.", "Заблокированных ответов нет. Очередь доставки чиста. 🖤"),
  deliveries_heading: fixedReply("Заголовок доставок — /deliveries", "Заголовок списка заблокированных доставок.", "🖤 <b>Ответы, ожидающие решения Творца</b>"),
  deliveries_retry_hint: fixedReply("Подсказка повтора доставки — /deliveries", "Формат команды повтора доставки.", "Повторить: /delivery_retry UPDATE_ID"),
  deliveries_cancel_hint: fixedReply("Подсказка отмены доставки — /deliveries", "Формат команды отмены доставки.", "Отменить: /delivery_cancel UPDATE_ID"),
  deliveries_order_hint: fixedReply("Порядок доставки — /deliveries", "Напоминание сохранять FIFO-порядок очереди.", "Сначала решай самую раннюю задачу, чтобы сохранить порядок."),
  deliveries_row: fixedReply("Строка очереди доставки — /deliveries", "Формат одной заблокированной доставки с ID задачи, чатом и фрагментом.", "• Update <code>{update_id}</code> · chat <code>{chat_id}</code> · фрагмент {part_index}/{part_count}\n  {reason}", { "update_id": "123456", "chat_id": "-1001234567890", "part_index": "2", "part_count": "4", "reason": "Telegram временно недоступен" }),
  deliveries_reason_missing: fixedReply("Причина не сохранена — /deliveries", "Подпись, если у заблокированной доставки отсутствует текст причины.", "Причина не сохранена."),
  delivery_retry_success: fixedReply("Доставка возвращена в очередь — /delivery_retry", "Подтверждение успешного возврата доставки.", "Ответ <code>{update_id}</code> возвращён в очередь и продолжится с первого неподтверждённого фрагмента. 🖤", {"update_id":"123456"}),
  delivery_retry_usage: fixedReply("Формат — /delivery_retry", "Подсказка по формату команды повтора.", "Формат: /delivery_retry UPDATE_ID"),
  delivery_retry_missing: fixedReply("Доставка не найдена — /delivery_retry", "Ответ, если задача не найдена или уже изменила состояние.", "Ответ не найден среди заблокированных задач или его состояние уже изменилось. Посмотри /deliveries."),
  delivery_cancel_success: fixedReply("Доставка отменена — /delivery_cancel", "Подтверждение отмены оставшихся фрагментов доставки.", "Ответ <code>{update_id}</code> отменён. Очередь продолжит работу. 🖤", {"update_id":"123456"}),
  delivery_cancel_usage: fixedReply("Формат — /delivery_cancel", "Подсказка по формату команды отмены.", "Формат: /delivery_cancel UPDATE_ID"),
  delivery_cancel_missing: fixedReply("Доставка не найдена — /delivery_cancel", "Ответ, если задача не найдена среди заблокированных доставок.", "Задача не найдена среди заблокированных ответов."),
  chat_migrations_empty: fixedReply("Миграций нет — /chat_migrations", "Сообщение при отсутствии ожидающих миграций групп.", "Ожидающих миграций групп нет. 🖤"),
  chat_migrations_heading: fixedReply("Заголовок миграций — /chat_migrations", "Заголовок динамического списка миграций.", "🖤 <b>Миграции групп, ожидающие разрешения</b>"),
  chat_migrations_row: fixedReply("Строка миграции — /chat_migrations", "Формат одной записи ожидающей миграции Telegram-группы.", "• <code>{old_chat_id}</code> → <code>{new_chat_id}</code>\n  {last_error}", { "old_chat_id": "-1001000000000", "new_chat_id": "-1002000000000", "last_error": "Ожидает переноса" }),
  chat_migrations_pending_reason: fixedReply("Миграция ожидает переноса — /chat_migrations", "Подпись, если Telegram ещё не передал причину или статус миграции.", "Ожидает переноса."),
  gemini_status_heading: fixedReply("Заголовок диагностики — /gemini_status", "Заголовок отчёта о доступе к Gemini и генерации.", "Проверка Gemini ({model}):", {"model":"gemini-3.5-flash-lite"}),
  gemini_status_api_label: fixedReply("Название этапа API — /gemini_status", "Подпись этапа проверки API и ключа Gemini.", "Доступ к API и ключ"),
  gemini_status_generation_label: fixedReply("Название этапа генерации — /gemini_status", "Подпись этапа тестовой генерации Gemini.", "Генерация ответа"),
  gemini_status_stage_skipped: fixedReply("Этап пропущен — /gemini_status", "Формат статуса этапа, который не запускался.", "{stage_label}: пропущен ({reason}).", {"stage_label":"Генерация ответа","reason":"API access check failed"}),
  gemini_status_stage_ok: fixedReply("Этап пройден — /gemini_status", "Формат успешного этапа диагностики.", "{stage_label}: OK, HTTP {status}, {duration_ms} мс.", {"stage_label":"Доступ к API и ключ","status":"200","duration_ms":"120"}),
  gemini_status_stage_error: fixedReply("Ошибка этапа — /gemini_status", "Формат неуспешного этапа диагностики.", "{stage_label}: ОШИБКА ({failure}; {detail}).", {"stage_label":"Генерация ответа","failure":"api_error","detail":"HTTP 503"}),
  gemini_status_reason_missing: fixedReply("Причина пропуска не указана — /gemini_status", "Значение, если диагностический этап пропущен без пояснения.", "нет причины"),
  gemini_status_stage_name_unknown: fixedReply("Имя этапа неизвестно — /gemini_status", "Значение, если Gemini не вернул название этапа ошибки.", "Error"),
  gemini_status_http_status_missing: fixedReply("HTTP-статус не указан — /gemini_status", "Значение, если диагностический этап не вернул HTTP-статус.", "нет"),
  gemini_status_stage_detail_missing: fixedReply("Подробности ошибки отсутствуют — /gemini_status", "Значение, если Gemini не вернул дополнительное описание ошибки.", "нет подробностей"),
  gemini_status_failure_unknown: fixedReply("Тип ошибки неизвестен — /gemini_status", "Значение, если диагностика не классифицировала причину ошибки.", "unknown"),
  gemini_status_stage_error_detail: fixedReply("Формат деталей ошибки — /gemini_status", "Формат названия этапа, HTTP-статуса, длительности и сообщения.", "{stage_name}, HTTP {http_status}, {duration_ms} мс, {message}", { "stage_name": "Error", "http_status": "503", "duration_ms": "120", "message": "Service unavailable" }),
  gemini_status_network_failure_detail: fixedReply("Формат сетевой ошибки — /gemini_status", "Формат причины, длительности и описания сетевого сбоя.", "{cause_name}, {duration_ms} мс, причина: {cause_message}", { "cause_name": "TimeoutError", "duration_ms": "120", "cause_message": "The request timed out" }),
  gemini_status_unconfigured: fixedReply("Gemini не настроен — /gemini_status", "Ответ, если Gemini API key отсутствует.", "Gemini не настроен: GEMINI_API_KEY отсутствует в окружении приложения."),
  gemini_status_success: fixedReply("Gemini доступен — /gemini_status", "Итоговое сообщение при успешной проверке Gemini.", "Обе проверки пройдены. Gemini доступен. 🖤"),
  gemini_status_failure: fixedReply("Gemini недоступен — /gemini_status", "Итоговое сообщение при неуспешной проверке Gemini.", "Проверка не пройдена."),
  allow_usage: fixedReply("Формат — /allow", "Подсказка по формату открытия личного доступа.", "Формат: /allow TELEGRAM_ID\nУчастник может узнать свой ID командой /whoami в личке со мной."),
  allow_success: fixedReply("Личный доступ открыт — /allow", "Подтверждение открытия личного доступа.", "🖤 Доступ к личному общению открыт для пользователя <code>{user_id}</code>.", {"user_id":"123456789"}),
  deny_usage: fixedReply("Формат — /deny", "Подсказка по формату отзыва личного доступа.", "Формат: /deny TELEGRAM_ID"),
  deny_success: fixedReply("Личный доступ отозван — /deny", "Подтверждение отзыва личного доступа.", "Доступ для пользователя <code>{user_id}</code> отозван.", {"user_id":"123456789"}),
  deny_missing: fixedReply("Личный доступ не найден — /deny", "Ответ, если пользователя нет в списке личного доступа.", "Пользователь не найден в списке доступа."),
  users_empty: fixedReply("Список личного доступа пуст — /users", "Сообщение при отсутствии пользователей с личным доступом.", "Список личного доступа пока пуст. Чтобы добавить участника, отправь /allow TELEGRAM_ID."),
  users_heading: fixedReply("Заголовок пользователей — /users", "Заголовок списка личного доступа.", "🖤 <b>Пользователи с доступом к личному общению</b>"),
  users_footer: fixedReply("Подсказка пользователей — /users", "Подсказка в конце списка личного доступа.", "Отозвать доступ: /deny TELEGRAM_ID"),
  users_row: fixedReply("Строка списка пользователей — /users", "Формат одной записи участника с личным доступом.", "• <code>{user_id}</code> — с {authorized_at}", { "user_id": "123456789", "authorized_at": "2026-12-20 12:00:00" }),
  access_empty: fixedReply("Нет разрешённых групп — /access", "Сообщение при отсутствии разрешённых групп.", "Сейчас нет ни одной разрешённой группы. Чтобы подключить эту группу, отправь здесь /authorize."),
  access_heading: fixedReply("Заголовок групп — /access", "Заголовок списка разрешённых групп.", "🖤 <b>Разрешённые группы MIB</b>"),
  access_footer: fixedReply("Подсказка групп — /access", "Подсказка в конце списка разрешённых групп.", "Чтобы отключить группу, отправь в ней /revoke от имени Творца."),
  access_row: fixedReply("Строка списка групп — /access", "Формат одной записи разрешённого сообщества.", "• {chat_title} — <code>{chat_id}</code>", { "chat_title": "MIB Community", "chat_id": "-1001234567890" }),
  access_missing_title: fixedReply("У группы нет названия — /access", "Название, которое показывается, если Telegram не вернул название разрешённой группы.", "Без названия"),
  id_success: fixedReply("ID найден — /id", "Telegram ID автора сообщения, на которое ответил Творец, включая ботов.", "Telegram ID: <code>{user_id}</code>", {"user_id":"123456789"}),
  id_unresolvable: fixedReply("Нельзя определить ID по username — /id", "Объяснение ограничения Telegram при поиске по username или ссылке.", "Я не могу получить ID аккаунта только по @username или ссылке на профиль — Telegram не передаёт мне эти сведения. Ответь командой /id на сообщение этого пользователя или бота."),
  id_usage: fixedReply("Как получить ID — /id", "Подсказка по использованию команды /id.", "Ответь командой /id на сообщение нужного пользователя или бота — я покажу его Telegram ID."),
  stats_period_format: fixedReply("Неверный период — /stats", "Подсказка по допустимым периодам статистики.", "Формат периода: 6h, 24h, 7d, 30d или YYYY-MM-DD YYYY-MM-DD."),
  stats_date_range: fixedReply("Неверный диапазон дат — /stats", "Сообщение при некорректном диапазоне дат статистики.", "Неверный диапазон дат. Пример: /stats 2026-12-01 2026-12-16"),
  summary_period_format: fixedReply("Неверный период — /summary", "Подсказка по допустимым периодам обзора.", "Формат периода: 6h, 24h, 7d, 30d или YYYY-MM-DD YYYY-MM-DD."),
  summary_date_range: fixedReply("Неверный диапазон дат — /summary", "Сообщение при некорректном диапазоне дат обзора.", "Неверный диапазон дат. Пример: /summary 2026-12-01 2026-12-16"),
  ask_usage: fixedReply("Как задать вопрос — /ask", "Подсказка, если команда вызвана без текста вопроса.", "Напиши вопрос после команды. Например: /ask Что обсуждали за сутки?"),
  search_usage: fixedReply("Формат поиска — /search", "Подсказка, если команда вызвана без поискового запроса.", "Формат: /search запрос. Например: /search последние новости о космическом телескопе."),
  history_failure_source_changed: fixedReply(
    "Исходная история изменилась — уведомление анализа",
    "Уведомление, если во время анализа часть исходных сообщений изменилась или была удалена.",
    "За время анализа часть исходных сообщений исчезла из сохранённой истории. Запусти анализ ещё раз — я возьму актуальную версию. 🖤",
  ),
  history_failure_technical: fixedReply(
    "Сбой анализа истории — уведомление",
    "Уведомление о технической ошибке фонового анализа истории.",
    "Не удалось завершить полный анализ истории из-за технического сбоя. Попробуй повторить запрос. 🖤",
  ),
  processing_deadline: fixedReply(
    "Время обработки истекло — уведомление",
    "Ответ, который отправляется, если MIB не завершил обработку запроса в отведённое время.",
    "Извините, не удалось завершить обработку запроса в отведённое время. Попробуйте отправить его ещё раз. 🖤",
  ),
  stats_report_heading: fixedReply(
    "Заголовок статистики — /stats",
    "Шапка отчёта со статистикой и периодом.",
    "<b>📊 Статистика MIB Intelligence</b>\n{period_label}\nСообщений: <b>{total_messages}</b>\nАктивных участников: <b>{active_participants}</b>",
    { "period_label": "за последние 24 часа", "total_messages": "120", "active_participants": "8" },
  ),
  stats_top_heading: fixedReply("Заголовок рейтинга — /stats", "Подпись списка самых активных участников.", "<b>Топ-5 по сообщениям:</b>"),
  stats_empty: fixedReply("Пустая статистика — /stats", "Сообщение, если за выбранный период нет сообщений.", "Пока нет сообщений за этот период."),
  stats_participant_row: fixedReply("Строка рейтинга — /stats", "Формат одной записи участника в рейтинге активности.", "{rank}. {participant_name} — <b>{message_count}</b>", { "rank": "1", "participant_name": "@mib_member", "message_count": "42" }),
  stats_participant_missing_name: fixedReply("У участника нет имени — /stats", "Подпись, если в рейтинге у участника нет username и имени.", "ID {user_id}", { "user_id": "123456789" }),
  technical_failure: fixedReply("Запрос не завершён — ответы MIB", "Нейтральное сообщение участнику, если MIB не смог обработать запрос. Технические подробности отправляются Творцу в личный чат.", "Не удалось завершить запрос. Попробуй отправить сообщение ещё раз. 🖤"),
  execution_failed_uncertain: fixedReply("Предыдущая попытка завершилась неопределённо", "Ответ, если MIB не может подтвердить результат прошлой обработки и не запускает команду повторно.", "Предыдущая попытка обработки завершилась с неопределённым результатом. Я не стал запускать команду повторно. Отправь её ещё раз новым сообщением. 🖤"),
  skill_ai_unavailable: fixedReply("ИИ-модуль недоступен — команда/навык", "Ответ, если для выбранного навыка временно отсутствует доступ к Gemini.", "ИИ-модуль сейчас недоступен. Попробуй немного позже. 🖤"),
  skill_chat_data_unavailable: fixedReply("Нет доступа к данным чата — команда/навык", "Ответ, если выбранному навыку недоступны данные текущего сообщества.", "У этого навыка сейчас нет доступа к необходимым данным текущего чата. 🖤"),
  skill_not_configured: fixedReply("Навык не подключён", "Ответ, если для распознанного запроса пока нет активного обработчика.", "Этот навык пока не подключён."),
  ai_answer_empty: fixedReply("ИИ не сформировал ответ — /ask и обычный диалог", "Ответ, если модель не вернула текст после обработки запроса.", "Не получилось сформулировать ответ. Попробуй ещё раз."),
  history_analysis_already_sent: fixedReply("Анализ уже был отправлен", "Ответ на повторный запрос, для которого анализ уже завершён и доставлен.", "Этот запрос на анализ истории уже был обработан. 🖤"),
  history_analysis_failed: fixedReply("Предыдущий анализ завершился ошибкой", "Ответ на повторный запрос, если предыдущая задача анализа истории завершилась ошибкой.", "Предыдущая попытка анализа завершилась с ошибкой. Отправь новый запрос, чтобы повторить её. 🖤"),
  history_analysis_running: fixedReply("Анализ уже выполняется", "Ответ на повторный запрос, если фоновый анализ истории ещё выполняется.", "Этот анализ уже выполняется. Я пришлю результат отдельным сообщением, когда он будет готов. 🖤"),
  history_analysis_no_messages: fixedReply("Нет сообщений для анализа", "Ответ, если в сохранённой истории нет сообщений, подходящих для полного анализа.", "В сохранённой истории пока нет сообщений для анализа. 🖤"),
  history_analysis_acknowledged: fixedReply("Запрос на анализ принят", "Подтверждение запуска фонового анализа сохранённой истории.", "Приняла запрос на полный анализ сохранённой истории. Обработаю её поэтапно и пришлю результат отдельным сообщением. 🖤"),
  history_answer_empty: fixedReply("Нет сообщений за период — ответ по истории", "Ответ, если за выбранный период нет сообщений и тематической памяти для ответа.", "🖤 <b>MIB Intelligence</b>\nВ переписке {period_label} пока нет подходящих сообщений для ответа.", { "period_label": "за последние 24 часа" }),
  history_answer_invalid: fixedReply("Не удалось разобрать ответ по истории", "Ответ, если модель вернула пустой или некорректный ответ при работе с историей.", "Не получилось разобрать ответ ИИ. Попробуй ещё раз."),
  summary_empty: fixedReply("Нет сообщений для обзора", "Заголовок и сообщение, если за выбранный период нет текстовых сообщений для обзора.", "🖤 <b>Обзор обсуждений</b>\n{period_label}\n\nЗа этот период текстовых сообщений не найдено.", { "period_label": "за последние 6 часов" }),
  summary_report: fixedReply("Формат готового обзора — /summary", "Заголовок и форматирование результата полного обзора; текст, созданный Gemini, безопасно экранируется как переменное значение.", "🖤 <b>Обзор обсуждений</b>\n{period_label}\n\n{summary_text}", { "period_label": "за последние 6 часов", "summary_text": "Главные темы и решения сообщества." }),
  summary_answer_invalid: fixedReply("Не удалось разобрать обзор", "Ответ, если модель вернула пустой или некорректный ответ для обзора переписки.", "Не получилось разобрать ответ ИИ. Попробуй ещё раз."),
  outgoing_answer_blocked: fixedReply("Ответ скрыт проверкой безопасности", "Сообщение, если локальная проверка запретила отправку сгенерированного ответа. Изменение текста не отключает и не меняет проверку.", "Кажется, в этом ответе есть информация, которую нельзя передавать. Попробую оставить эту часть за кадром. 🖤"),
  ai_unavailable: fixedReply("ИИ-модуль недоступен", "Ответ, если Gemini API key отсутствует.", "ИИ-модуль пока не подключён. Попробуйте позже."),
});

export function escapeTelegramTemplateValue(value) {
  return String(value ?? "").replace(/[&<>"]/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
  })[character]);
}

export function normalizeCommandReplyTemplate(value, key) {
  const definition = COMMAND_REPLY_CATALOG[key];
  if (!definition || typeof value !== "string") return null;
  const template = value.replace(/\r\n?/g, "\n").trim();
  if (!template || template.length > MAX_TEMPLATE_LENGTH ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(template)) return null;

  const placeholders = [...template.matchAll(/\{([a-z_]+)\}/g)].map(match => match[1]);
  if (placeholders.some(name => !definition.variables.includes(name))) return null;
  if (/\{[^{}]*\}/.test(template.replace(/\{([a-z_]+)\}/g, ""))) return null;

  const withoutTags = template.replace(/<\/?([a-z]+)>/gi, (tag, name) => {
    if (!ALLOWED_TAGS.has(name.toLowerCase())) return tag;
    return "";
  });
  if (/[<>]/.test(withoutTags)) return null;

  const stack = [];
  for (const match of template.matchAll(/<\/?([a-z]+)>/gi)) {
    const tag = match[1].toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return null;
    const closing = match[0].startsWith("</");
    if (!closing) stack.push(tag);
    else if (stack.pop() !== tag) return null;
  }
  if (stack.length) return null;
  return template;
}

export function renderCommandReplyTemplate(template, variables = {}) {
  // Escape bare ampersands in authored text while preserving Telegram's basic entities.
  const safeTemplate = String(template).replace(/&(?!(?:amp|lt|gt|quot|#39);)/g, "&amp;");
  return safeTemplate.replace(/\{([a-z_]+)\}/g, (_match, name) =>
    escapeTelegramTemplateValue(variables[name] ?? ""),
  );
}

export async function getCommandReply(db, key, variables = {}) {
  const definition = COMMAND_REPLY_CATALOG[key];
  if (!definition) return "";
  let template = definition.defaults.template;
  try {
    const row = await db.prepare(
      "SELECT template FROM command_reply_templates WHERE command_key = ?"
    ).bind(key).first();
    if (row?.template) {
      const valid = normalizeCommandReplyTemplate(row.template, key);
      if (valid) template = valid;
    }
  } catch (error) {
    console.warn("[MIB] Command reply settings unavailable; using safe default:", String(error?.message || error).slice(0, 160));
  }
  return renderCommandReplyTemplate(template, variables);
}
