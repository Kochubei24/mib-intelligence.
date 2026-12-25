(() => {
  const entry = document.getElementById("entry");
  const entryTitle = document.getElementById("entry-title");
  const entryMessage = document.getElementById("entry-message");
  const entryLoader = document.querySelector(".entry-loader");
  const app = document.getElementById("app");
  const refreshButton = document.getElementById("refresh-button");
  const sessionState = document.getElementById("session-state");
  const pageContent = document.getElementById("page-content");
  const overviewMarkup = pageContent.innerHTML;

  const loginButton = document.createElement("a");
  loginButton.id = "login-button";
  loginButton.className = "control-login-button is-hidden";
  loginButton.href = "/api/control/login";
  loginButton.textContent = "Войти через Telegram";
  entry.insertBefore(loginButton, entryLoader);

  const logoutButton = document.createElement("button");
  logoutButton.id = "logout-button";
  logoutButton.className = "control-logout-button";
  logoutButton.type = "button";
  logoutButton.textContent = "Выйти";
  document.querySelector(".topbar-right").insertBefore(logoutButton, refreshButton);

  const PROFILE_CATEGORIES = [
    "self_reported",
    "interests",
    "communication_style",
    "values",
    "observed_behaviors",
    "personality_traits",
  ];

  const pages = {
    overview: {
      kicker: "CONTROL / OVERVIEW",
      breadcrumb: "ОБЗОР",
      title: "С возвращением, Творец.",
      description: "Всё управление MIB — в одном месте. Начинаем с прочной основы.",
    },
    chat: {
      kicker: "CONTROL / CHAT",
      breadcrumb: "ЧАТ",
      title: "Чаты MIB",
      description: "Живой просмотр разрешённых сообществ и общение от имени MIB.",
    },
    communities: {
      kicker: "CONTROL / COMMUNITIES",
      breadcrumb: "СООБЩЕСТВА",
      title: "Сообщества",
      description: "Разрешённые группы MIB и сводка по сохранённой истории.",
      symbol: "◈",
      heading: "Управление сообществами",
      text: "Список разрешённых групп загружается из базы данных MIB.",
    },
    people: {
      kicker: "CONTROL / PEOPLE",
      breadcrumb: "ПОЛЬЗОВАТЕЛИ",
      title: "Пользователи",
      description: "Участники разрешённых сообществ и их сообщения, полученные MIB.",
      symbol: "◎",
      heading: "Пользователи и доступ",
      text: "Каталог участников с возможностью открыть их профиль и подтверждающие наблюдения.",
    },
    memory: {
      kicker: "CONTROL / PERSONALITY MEMORY",
      breadcrumb: "ПАМЯТЬ О ЛИЧНОСТЯХ",
      title: "Память о личностях",
      description: "Постепенно формирующиеся профили с указанием источников и степени уверенности.",
      symbol: "⌁",
      heading: "Профили и контекст",
      text: "Самоописания, интересы, наблюдаемое поведение и отдельно обозначенные мнения других участников.",
    },
    delivery: {
      kicker: "CONTROL / OPERATIONS",
      breadcrumb: "ОПЕРАЦИИ",
      title: "Операции и доставка",
      description: "Состояние обработки запросов, фоновых задач и доставки ответов MIB.",
      symbol: "⇢",
      heading: "Очередь и доставка",
      text: "Текущие операции, ожидающие доставки, импорт истории, повторы и задачи, требующие внимания.",
    },
    commandReplies: {
      kicker: "CONTROL / COMMAND REPLIES",
      breadcrumb: "РЕПЛИКИ КОМАНД",
      title: "Голос MIB",
      description: "Настраивай служебные ответы, проверяй результат и сохраняй изменения.",
    },
    security: {
      kicker: "CONTROL / SECURITY",
      breadcrumb: "БЕЗОПАСНОСТЬ",
      title: "Безопасность",
      description: "Защита доступа к панели и контроль важных событий.",
      symbol: "⌑",
      heading: "Защищённый контур",
      text: "Настройки доступа, активные сессии и журнал важных действий. Все административные права проверяются сервером.",
    },
  };

  function showLogin(title, message) {
    app.classList.add("is-hidden");
    app.setAttribute("aria-hidden", "true");
    entry.classList.remove("is-hidden");
    entryTitle.textContent = title;
    entryMessage.textContent = message;
    loginButton.classList.remove("is-hidden");
    entryLoader.classList.add("is-hidden");
  }

  function showApp() {
    entry.classList.add("is-hidden");
    app.classList.remove("is-hidden");
    app.setAttribute("aria-hidden", "false");
  }

  async function requestSession(method = "GET") {
    return fetch("/api/control/session", {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
  }

  async function readResponse(response) {
    let data = {};
    try { data = await response.json(); } catch { data = {}; }
    return { response, data };
  }

  function updateTimestamp() {
    const now = new Date();
    const time = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit",
    }).format(now);
    const date = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Kyiv", day: "2-digit", month: "short",
    }).format(now).replace(".", "");
    document.getElementById("local-date").textContent = date.toUpperCase() + " / " + time;
    sessionState.innerHTML = '<span class="live-dot"></span>СЕАНС АКТИВЕН';
  }

  let communityCache = [];
  let renderVersion = 0;
  let peopleActiveSection = "people";
  let peopleChatId = "";
  let peopleQuery = "";
  let peopleDirectoryCache = [];
  let currentProfileUserId = "";
  let currentProfileRevision = 0;
  let operationsJournalCursor = null;
  let operationsNotice = "";
  let chatActiveId = "";
  let chatMessages = [];
  let chatHasMore = false;
  let chatPollTimer = null;
  let chatPollBusy = false;
  let chatReplyTarget = null;
  const chatReactionPending = new Set();
  const CHAT_REACTION_EMOJIS = ["👍", "❤️", "🔥", "😂", "😮", "😢", "👏", "🎉", "🤔", "👀", "💯", "🤝"];
  let chatPageVersion = 0;



  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, character => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[character]);
  }

  function formatCount(value) {
    const number = Number(value);
    return new Intl.NumberFormat("ru-RU").format(Number.isFinite(number) && number >= 0 ? number : 0);
  }

  function formatCommunityDate(value) {
    if (!value) return "Нет сохранённых сообщений";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Дата неизвестна";
    return new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Kyiv",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  }

  function renderCommunityList(communities) {
    if (!communities.length) {
      return '<section class="community-empty">' +
        '<div class="placeholder-mark" aria-hidden="true">◈</div>' +
        '<h2>Пока нет разрешённых сообществ</h2>' +
        '<p>Когда MIB будет добавлен в группу и получит разрешение через /authorize, она появится здесь автоматически.</p>' +
        '</section>';
    }

    const cards = communities.map(group => {
      const type = group.chatType === "supergroup" ? "СУПЕРГРУППА" : "ГРУППА";
      const pauseLabel = group.responsesPaused
        ? '<span class="community-paused-label">ОТВЕТЫ НА ПАУЗЕ</span>'
        : "";
      return '<button class="community-card" type="button" data-community-id="' + escapeHtml(group.chatId) + '">' +
        '<div class="community-card-top"><span class="community-type">' + type + '</span>' +
        '<span class="community-access"><i></i>ДОСТУП РАЗРЕШЁН</span></div>' +
        '<h2>' + escapeHtml(group.title) + '</h2>' +
        pauseLabel +
        '<div class="community-card-stats"><span><b>' + formatCount(group.messageCount) + '</b> сообщений</span>' +
        '<span><b>' + formatCount(group.participantCount) + '</b> участников</span></div>' +
        '<div class="community-card-foot"><span>Последняя активность</span><b>' +
        escapeHtml(formatCommunityDate(group.lastMessageAt)) + '</b></div>' +
        '<span class="community-card-arrow" aria-hidden="true">↗</span>' +
        '</button>';
    }).join("");

    return '<section class="community-list-section">' +
      '<div class="section-header"><div><div class="section-kicker">AUTHORIZED SPACES</div>' +
      '<h2>Разрешённые сообщества</h2></div><span class="section-note">' +
      formatCount(communities.length) + ' АКТИВНЫХ ГРУПП</span></div>' +
      '<div class="community-grid">' + cards + '</div></section>';
  }

  function renderCommunityDetails(chatId) {
    const group = communityCache.find(item => item.chatId === chatId);
    if (!group) {
      void renderPage("communities");
      return;
    }

    renderVersion += 1;
    document.getElementById("page-kicker").textContent = "CONTROL / COMMUNITY";
    document.getElementById("breadcrumb-current").textContent = "СООБЩЕСТВО";
    document.getElementById("page-title").textContent = group.title;
    document.getElementById("page-description").textContent = "Состояние сообщества, ответы MIB и прямое управление сообщениями.";
    const paused = group.responsesPaused === true;
    const slashCommandsEnabled = group.slashCommandsEnabled === true;
    const savedRequestId = readManualRequestId(group.chatId) || "";

    pageContent.innerHTML =
      '<div class="community-detail-toolbar"><button class="community-back" type="button" data-action="back-to-communities">← Все сообщества</button>' +
      '<span class="community-access"><i></i>ДОСТУП РАЗРЕШЁН</span></div>' +
      '<section class="community-detail-panel">' +
        '<div class="section-kicker">COMMUNITY / ' + (group.chatType === "supergroup" ? "SUPERGROUP" : "GROUP") + '</div>' +
        '<h2>' + escapeHtml(group.title) + '</h2>' +
        '<p>Идентификатор чата: <code>' + escapeHtml(group.chatId) + '</code></p>' +
        '<div class="community-detail-stats">' +
          '<div class="community-stat"><span>СОХРАНЁННЫЕ СООБЩЕНИЯ</span><b>' + formatCount(group.messageCount) + '</b></div>' +
          '<div class="community-stat"><span>УЧАСТНИКИ В ИСТОРИИ</span><b>' + formatCount(group.participantCount) + '</b></div>' +
          '<div class="community-stat"><span>ПОСЛЕДНЯЯ АКТИВНОСТЬ</span><b class="community-stat-date">' + escapeHtml(formatCommunityDate(group.lastMessageAt)) + '</b></div>' +
        '</div>' +
        '<div class="community-detail-divider"></div>' +
        '<section class="community-control-section">' +
          '<div class="section-kicker">AUTOMATIC RESPONSES</div>' +
          '<div class="community-control-heading"><div><h3>Ответы MIB</h3>' +
          '<p>Управление автоматическими ответами в этом сообществе.</p></div>' +
          '<span class="response-state ' + (paused ? "is-paused" : "is-active") + '">' +
          (paused ? "НА ПАУЗЕ" : "ВКЛЮЧЕНЫ") + '</span></div>' +
          '<button class="community-action-button ' + (paused ? "is-resume" : "is-pause") +
          '" type="button" data-action="toggle-pause" data-chat-id="' + escapeHtml(group.chatId) + '" data-paused="' + (paused ? "true" : "false") + '" aria-pressed="' + (paused ? "true" : "false") + '">' +
          (paused ? "Возобновить ответы" : "Приостановить ответы") + '</button>' +
          '<div id="response-pause-feedback" class="control-feedback" role="status" aria-live="polite"></div>' +
          '<p class="community-control-note">Даже на паузе MIB продолжает сохранять новые сообщения и обновлять «Память о личностях». Автоматические ответы на новые сообщения не создаются. Уже начатый запрос может завершиться.</p>' +
        '</section>' +
        '<div class="community-detail-divider"></div>' +
        '<section class="community-control-section">' +
          '<div class="section-kicker">COMMANDS</div>' +
          '<div class="community-control-heading"><div><h3>Реагировать на команды</h3>' +
          '<p>Управление slash-командами MIB отдельно для этого сообщества.</p></div>' +
          '<span class="response-state ' + (slashCommandsEnabled ? "is-active" : "is-paused") + '">' +
          (slashCommandsEnabled ? "ВКЛЮЧЕНО" : "ОТКЛЮЧЕНО") + '</span></div>' +
          '<button class="community-action-button ' + (slashCommandsEnabled ? "is-pause" : "is-resume") +
          '" type="button" data-action="toggle-slash-commands" data-chat-id="' + escapeHtml(group.chatId) + '" data-enabled="' + (slashCommandsEnabled ? "true" : "false") + '" aria-pressed="' + (slashCommandsEnabled ? "true" : "false") + '">' +
          (slashCommandsEnabled ? "Отключить команды" : "Включить команды") + '</button>' +
          '<p class="community-control-note">Когда отключено, MIB игнорирует slash-команды в этой группе. Обращения «Миб, ...» и ответы на сообщения MIB продолжают работать. Административные команды /authorize, /revoke и /id не зависят от этой настройки.</p>' +
          '<div id="slash-commands-feedback" class="control-feedback" role="status" aria-live="polite"></div>' +
        '</section>' +
        '<div class="community-detail-divider"></div>' +
        '<section class="community-control-section">' +
          '<div class="section-kicker">MANUAL MESSAGE</div>' +
          '<h3>Написать от имени MIB</h3>' +
          '<p>Сообщение будет отправлено в выбранную группу и сохранено в истории. Эта функция доступна даже во время паузы ответов.</p>' +
          '<form id="manual-message-form" class="manual-message-form" data-chat-id="' + escapeHtml(group.chatId) +
          '" data-request-id="' + escapeHtml(savedRequestId) + '">' +
            '<label for="manual-message-text">Текст сообщения</label>' +
            '<textarea id="manual-message-text" name="text" rows="5" maxlength="3500" placeholder="Напиши сообщение, которое MIB должен отправить в эту группу…" required></textarea>' +
            '<div class="manual-message-footer"><span>До 3 500 символов</span><button class="community-action-button is-send" type="submit">Отправить как MIB <span aria-hidden="true">↗</span></button></div>' +
          '</form>' +
          '<div id="manual-message-feedback" class="control-feedback" role="status" aria-live="polite"></div>' +
          '<button id="manual-message-reset" class="manual-reset-button is-hidden" type="button" data-action="reset-message-attempt">Создать новую попытку</button>' +
        '</section>' +
        '<div class="community-detail-divider"></div>' +
        '<span class="community-meta">ДОСТУП РАЗРЕШЁН С ' + escapeHtml(formatCommunityDate(group.authorizedAt)) + '</span>' +
      '</section>';

    document.querySelectorAll(".nav-item[data-section]").forEach(button => {
      const active = button.dataset.section === "communities";
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    bindCommunityControlHandlers();
  }

  function bindDirectControlHandler(element, eventName, handler) {
    if (!element || !element.dataset || typeof element.addEventListener !== "function") return false;
    const marker = "mib" + eventName.charAt(0).toUpperCase() + eventName.slice(1) + "Bound";
    if (element.dataset[marker] === "true") return true;
    element.dataset[marker] = "true";
    element.addEventListener(eventName, event => {
      if (eventName === "submit") event.preventDefault();
      event.stopPropagation();
      void handler(element);
    });
    return true;
  }

  function bindCommunityControlHandlers() {
    bindDirectControlHandler(
      pageContent.querySelector('[data-action="toggle-pause"]'),
      "click",
      toggleCommunityPause,
    );
    bindDirectControlHandler(
      pageContent.querySelector('[data-action="toggle-slash-commands"]'),
      "click",
      toggleCommunitySlashCommands,
    );
    bindDirectControlHandler(
      pageContent.querySelector("#manual-message-form"),
      "submit",
      sendManualMessage,
    );
  }

  function bindCreatorChatComposer() {
    bindDirectControlHandler(
      pageContent.querySelector("#creator-chat-form"),
      "submit",
      sendCreatorChatMessage,
    );
  }

  async function loadCommunities() {
    const response = await fetch("/api/control/communities", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    const result = await readResponse(response);
    if (response.status === 401) {
      showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
      return null;
    }
    if (!response.ok || result.data.ok !== true || !Array.isArray(result.data.communities)) {
      throw new Error("Не удалось загрузить список сообществ.");
    }
    return result.data.communities;
  }

  async function loadPeopleDirectory(chatId, query = "") {
    const params = new URLSearchParams({ chatId, q: query });
    const response = await fetch("/api/control/people?" + params.toString(), {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    const result = await readResponse(response);
    if (response.status === 401) {
      showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
      return null;
    }
    if (!response.ok || result.data.ok !== true || !Array.isArray(result.data.participants)) {
      const messages = {
        community_not_found: "Выбранное сообщество больше не разрешено.",
        people_unavailable: "Не удалось загрузить участников сообщества.",
      };
      throw new Error(messages[result.data.error] || "Не удалось загрузить список участников.");
    }
    return result.data.participants;
  }

  async function loadCommandReplies() {
    const response = await fetch("/api/control/command-replies", { method: "GET", credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
    const result = await readResponse(response);
    if (response.status === 401) { showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт."); return null; }
    if (!response.ok || result.data.ok !== true || !Array.isArray(result.data.replies)) throw new Error("Не удалось загрузить настройки реплик команд.");
    return result.data.replies;
  }

  async function submitCommandReply(key, template, action) {
    const response = await fetch("/api/control/command-replies", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ key, template, action }) });
    const result = await readResponse(response);
    if (response.status === 401) { showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт."); throw new Error("Сеанс завершён."); }
    if (!response.ok || result.data.ok !== true) {
      const errors = { invalid_template: "Проверь текст: неизвестная переменная или некорректное форматирование.", unknown_command_reply: "Неизвестная реплика.", command_reply_save_failed: "Не удалось сохранить изменение." };
      throw new Error(errors[result.data.error] || "Не удалось выполнить действие.");
    }
    return result.data;
  }

  function buildCommandReplyGroups(replies) {
    const entries = replies.map(reply => ({
      reply,
      tokens: [...new Set(
        (String(reply.label || "") + " " + String(reply.description || "")).match(/\/[a-z0-9_]+/gi) || []
      )],
    }));
    const parent = entries.map((_, index) => index);
    const find = index => {
      if (parent[index] !== index) parent[index] = find(parent[index]);
      return parent[index];
    };
    const unite = (left, right) => {
      const leftRoot = find(left);
      const rightRoot = find(right);
      if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
    };
    const tokenOwner = new Map();

    entries.forEach((entry, index) => {
      for (const token of entry.tokens) {
        const normalized = token.toLowerCase();
        if (tokenOwner.has(normalized)) unite(index, tokenOwner.get(normalized));
        else tokenOwner.set(normalized, index);
      }
    });

    const groups = new Map();
    entries.forEach((entry, index) => {
      const groupKey = entry.tokens.length ? "command-" + find(index) : "general";
      let group = groups.get(groupKey);
      if (!group) {
        group = { tokens: [], replies: [] };
        groups.set(groupKey, group);
      }
      for (const token of entry.tokens) {
        if (!group.tokens.some(existing => existing.toLowerCase() === token.toLowerCase())) {
          group.tokens.push(token);
        }
      }
      group.replies.push(entry.reply);
    });
    return [...groups.values()].map((group, index) => ({
      ...group,
      id: "reply-command-panel-" + index,
      title: group.tokens.length ? group.tokens.join(" · ") : "Общие реплики",
    }));
  }

  function replyCountLabel(count) {
    const remainder10 = count % 10;
    const remainder100 = count % 100;
    const noun = remainder10 === 1 && remainder100 !== 11
      ? "реплика"
      : remainder10 >= 2 && remainder10 <= 4 && (remainder100 < 12 || remainder100 > 14)
        ? "реплики"
        : "реплик";
    return count + " " + noun;
  }

  function renderCommandReplyEditor(reply) {
    return '<article class="reply-editor-card" data-reply-card="' + escapeHtml(reply.key) + '">' +
      '<div class="reply-editor-head"><div><div class="section-kicker">REPLY / ' + escapeHtml(reply.key.toUpperCase()) + '</div><h3>' + escapeHtml(reply.label) + '</h3><p>' + escapeHtml(reply.description) + '</p></div><span class="reply-editor-state">' + (reply.isCustomized ? "ИЗМЕНЕНО" : "СТАНДАРТ") + '</span></div>' +
      '<label class="reply-editor-label" for="reply-template-' + escapeHtml(reply.key) + '">Текст ответа</label>' +
      '<textarea id="reply-template-' + escapeHtml(reply.key) + '" class="reply-editor-textarea" data-command-template="' + escapeHtml(reply.key) + '" rows="5" maxlength="3500" spellcheck="true">' + escapeHtml(reply.template) + '</textarea>' +
      '<div class="reply-editor-vars"><b>Переменные:</b> ' + (reply.variables.length ? reply.variables.map(name => '<code>{' + escapeHtml(name) + '}</code>').join(" ") : "нет") + '</div>' +
      '<div class="reply-preview-wrap"><span class="reply-editor-label">Предпросмотр</span><pre class="reply-preview" data-reply-preview="' + escapeHtml(reply.key) + '">' + escapeHtml(reply.preview) + '</pre></div>' +
      '<div class="reply-editor-actions"><button class="community-action-button" type="button" data-action="preview-command-reply" data-key="' + escapeHtml(reply.key) + '">Проверить</button><button class="community-action-button is-primary" type="button" data-action="save-command-reply" data-key="' + escapeHtml(reply.key) + '">Сохранить</button></div>' +
      '<p class="reply-editor-status" data-reply-status="' + escapeHtml(reply.key) + '" aria-live="polite"></p>' +
    '</article>';
  }

  function renderCommandReplyCards(replies) {
    const groups = buildCommandReplyGroups(replies);
    const intro = '<section class="reply-editor-intro">' +
      '<div class="section-kicker">CREATOR / MESSAGE DESIGN</div>' +
      '<h2>Настрой служебные сообщения</h2>' +
      '<p>Изменения влияют только на текст ответа. Команды, права доступа и их поведение остаются неизменными.</p>' +
      '<div class="reply-editor-note">Разрешены Telegram-теги &lt;b&gt;, &lt;i&gt;, &lt;u&gt;, &lt;s&gt;, &lt;code&gt; и &lt;pre&gt;. Значения переменных автоматически экранируются.</div>' +
      '<div class="reply-editor-search"><label for="reply-command-search">БЫСТРЫЙ ПОИСК</label><input id="reply-command-search" type="search" data-reply-search placeholder="Например, /id или /start" autocomplete="off" spellcheck="false" aria-label="Поиск команды или реплики"></div>' +
      '<p class="reply-editor-search-status" data-reply-search-status aria-live="polite">Разделов: ' + groups.length + '. Выбери команду, чтобы раскрыть её настройки.</p>' +
      '</section>' +
      '<section class="reply-command-grid" aria-label="Команды и служебные реплики">' +
      groups.map(group => {
        const searchText = [
          group.title,
          ...group.tokens,
          ...group.replies.flatMap(reply => [
            reply.key, reply.label, reply.description, reply.template,
          ]),
        ].join(" ").toLocaleLowerCase("ru");
        return '<article class="reply-command-item" data-reply-command-item data-search="' + escapeHtml(searchText) + '">' +
          '<button class="reply-command-button" type="button" data-action="toggle-reply-command" data-panel-id="' + escapeHtml(group.id) + '" aria-expanded="false" aria-controls="' + escapeHtml(group.id) + '">' +
            '<span class="reply-command-name">' + escapeHtml(group.title) + '</span>' +
            '<span class="reply-command-meta">' + replyCountLabel(group.replies.length) + '</span>' +
            '<span class="reply-command-chevron" aria-hidden="true">⌄</span>' +
          '</button>' +
          '<section class="reply-command-panel" id="' + escapeHtml(group.id) + '" hidden aria-label="Настройки ' + escapeHtml(group.title) + '">' +
            '<div class="reply-command-panel-heading"><span class="section-kicker">РЕДАКТИРОВАНИЕ ОТВЕТОВ</span><span>' + replyCountLabel(group.replies.length) + '</span></div>' +
            '<div class="reply-editor-list">' + group.replies.map(renderCommandReplyEditor).join("") + '</div>' +
          '</section>' +
        '</article>';
      }).join("") +
      '</section>';
    return intro;
  }

  async function performCommandReplyAction(button, action) {
    const key = button?.dataset.key || "";
    const card = button?.closest("[data-reply-card]");
    const textarea = card?.querySelector("[data-command-template]");
    const preview = card?.querySelector("[data-reply-preview]");
    const status = card?.querySelector("[data-reply-status]");
    if (!key || !textarea || !preview || !status || button.disabled) return;
    button.disabled = true; status.textContent = action === "save" ? "Сохраняем…" : "Проверяем…";
    try {
      const result = await submitCommandReply(key, textarea.value, action);
      preview.innerHTML = result.preview || result.reply?.preview || "";
      status.textContent = action === "save" ? "Изменение сохранено." : "Предпросмотр обновлён. Настройка ещё не сохранена.";
      if (action === "save") { const state = card.querySelector(".reply-editor-state"); if (state) state.textContent = "ИЗМЕНЕНО"; }
    } catch (error) { status.textContent = error.message || "Не удалось выполнить действие."; }
    finally { button.disabled = false; }
  }
  async function loadOperations(beforeEventId = "") {
    const url = beforeEventId
      ? "/api/control/operations?before=" + encodeURIComponent(beforeEventId)
      : "/api/control/operations";
    const response = await fetch(url, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    const result = await readResponse(response);
    if (response.status === 401) {
      showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
      return null;
    }
    if (!response.ok || result.data.ok !== true || !result.data.summary) {
      throw new Error("Не удалось получить состояние операций и доставки.");
    }
    return result.data;
  }

  async function loadPersonProfile(chatId, userId) {
    const params = new URLSearchParams({ chatId, userId });
    const response = await fetch("/api/control/people?" + params.toString(), {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    const result = await readResponse(response);
    if (response.status === 401) {
      showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
      return null;
    }
    if (!response.ok || result.data.ok !== true || !result.data.person || !result.data.profile) {
      const messages = {
        participant_not_found: "Участник больше не найден в истории этого сообщества.",
        community_not_found: "Выбранное сообщество больше не разрешено.",
      };
      throw new Error(messages[result.data.error] || "Не удалось загрузить память об участнике.");
    }
    return result.data;
  }

  function confidenceLabel(value) {
    if (value === "high") return "Высокая уверенность";
    if (value === "medium") return "Средняя уверенность";
    return "Предварительное наблюдение";
  }

  function renderEvidence(sources) {
    if (!Array.isArray(sources) || !sources.length) return "";
    return '<div class="profile-evidence"><div class="profile-evidence-title">ОСНОВАНИЕ</div>' +
      sources.map(source => {
        if (source.unavailable) {
          return '<div class="profile-evidence-missing">Исходное сообщение ' +
            '<code>#' + escapeHtml(source.messageId) + '</code> уже отсутствует в обычной истории. ' +
            'Сводный факт сохранён независимо от срока хранения сообщений.</div>';
        }
        return '<article class="profile-evidence-item">' +
          '<div class="profile-evidence-meta"><b>' + escapeHtml(source.authorName || "Участник") + '</b>' +
          '<span>№ ' + escapeHtml(source.messageId) + '</span>' +
          '<time>' + escapeHtml(formatCommunityDate(source.date)) + '</time></div>' +
          '<p>' + escapeHtml(source.text || "Текст сообщения недоступен.") + '</p>' +
          '</article>';
      }).join("") + '</div>';
  }

  function renderProfileFact(fact, category, opinion = false) {
    const basisLabels = {
      self_reported: "Сказал о себе",
      observed_behavior: "Наблюдение MIB",
      repeated_pattern: "Повторяющийся рисунок поведения",
    };
    const creatorEdit = fact.creatorEdit
      ? '<div class="profile-curator-note">Исправлено Творцом' +
        (fact.creatorEdit.note ? ': ' + escapeHtml(fact.creatorEdit.note) : '') +
        (fact.creatorEdit.editedAt ? ' · ' + escapeHtml(formatCommunityDate(fact.creatorEdit.editedAt)) : '') +
        '</div>'
      : '';
    const actions = fact.factId
      ? '<div class="profile-fact-actions">' +
        '<button type="button" data-action="edit-profile-fact" data-fact-id="' + escapeHtml(fact.factId) +
        '" data-fact-category="' + escapeHtml(category) + '">Исправить</button>' +
        '<button type="button" class="is-danger" data-action="remove-profile-fact" data-fact-id="' +
        escapeHtml(fact.factId) + '" data-fact-category="' + escapeHtml(category) + '">Удалить</button>' +
        '</div>'
      : '';
    return '<article class="profile-fact' + (opinion ? " is-opinion" : "") + '">' +
      '<p class="profile-fact-text">' + escapeHtml(fact.text) + '</p>' +
      '<div class="profile-fact-meta">' +
      '<span>' + escapeHtml(basisLabels[fact.basis] || confidenceLabel(fact.confidence)) + '</span>' +
      (!opinion ? '<span>' + escapeHtml(confidenceLabel(fact.confidence)) + '</span>' : '') +
      '</div>' + creatorEdit + renderEvidence(fact.sources) + actions + '</article>';
  }

  function renderProfileCategory(category, data) {
    const facts = Array.isArray(data?.facts) ? data.facts : [];
    const notes = {
      self_reported: "Прямые слова участника о себе. Это самоописание, а не внешняя оценка.",
      interests: "Темы и занятия, к которым участник проявлял интерес в переписке.",
      communication_style: "Контекстные особенности общения. Разные ситуации могут требовать разной манеры.",
      values: "Ценности, которые человек выражал собственными словами.",
      observed_behaviors: "Конкретные действия, замеченные MIB в переписке.",
      personality_traits: "Осторожные выводы, для которых нужны повторяющиеся подтверждения. Это не окончательные ярлыки.",
    };
    const body = facts.length
      ? facts.map(fact => renderProfileFact(fact, category)).join("")
      : '<p class="profile-empty-fact">Пока нет достаточных подтверждённых наблюдений.</p>';
    return '<section class="profile-category">' +
      '<div class="profile-category-heading"><h3>' + escapeHtml(data?.label || category) + '</h3>' +
      '<span>' + facts.length + '</span></div>' +
      '<p class="profile-category-note">' + escapeHtml(notes[category] || "") + '</p>' +
      '<div class="profile-facts">' + body + '</div></section>';
  }

  function renderPeopleList(people, errorMessage = "") {
    if (errorMessage) {
      return '<section class="community-empty"><div class="placeholder-mark">!</div>' +
        '<h2>Не удалось загрузить участников</h2><p>' + escapeHtml(errorMessage) + '</p>' +
        '<button class="community-retry" type="button" data-action="retry-people">Повторить</button></section>';
    }
    if (!people.length) {
      return '<section class="people-empty"><div class="placeholder-mark">◎</div>' +
        '<h2>Участники не найдены</h2><p>Попробуй изменить поисковый запрос или выбери другое сообщество. ' +
        'В список попадают только люди, чьи сообщения MIB сохранил после начала работы в группе.</p></section>';
    }
    return '<div class="people-list">' + people.map(person => {
      const profileLabel = person.hasProfile
        ? '<span class="person-profile-state is-ready">ПРОФИЛЬ СОЗДАН · РЕДАКЦИЯ ' + formatCount(person.profileRevision) + '</span>'
        : '<span class="person-profile-state">ПОКА НЕТ СФОРМИРОВАННОГО ПРОФИЛЯ</span>';
      const identity = person.username
        ? '<span>@' + escapeHtml(person.username) + '</span>'
        : '<span>ID ' + escapeHtml(person.userId) + '</span>';
      return '<button class="person-card" type="button" data-person-id="' + escapeHtml(person.userId) + '">' +
        '<span class="person-avatar" aria-hidden="true">' + escapeHtml((person.firstName || person.username || "У").slice(0,1).toUpperCase()) + '</span>' +
        '<span class="person-card-main"><b>' + escapeHtml(person.displayName) + '</b>' +
        '<span class="person-card-identity">' + identity + '</span>' +
        profileLabel + '</span>' +
        '<span class="person-card-stats"><b>' + formatCount(person.messageCount) + '</b><small>сообщений</small>' +
        '<small>' + escapeHtml(formatCommunityDate(person.lastMessageAt)) + '</small></span>' +
        '<span class="community-card-arrow" aria-hidden="true">↗</span>' +
        '</button>';
    }).join("") + '</div>';
  }

  async function renderPeopleWorkspace(section, version = ++renderVersion, chatId = peopleChatId, query = peopleQuery) {
    peopleActiveSection = section === "memory" ? "memory" : "people";
    peopleQuery = String(query || "").slice(0, 80);
    document.querySelectorAll(".nav-item[data-section]").forEach(button => {
      const active = button.dataset.section === peopleActiveSection;
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });

    pageContent.innerHTML = '<section class="community-loading"><span class="entry-loader"><span></span></span>' +
      '<p>Загружаем участников и их память…</p></section>';

    try {
      if (!communityCache.length) {
        const communities = await loadCommunities();
        if (version !== renderVersion || communities === null) return;
        communityCache = communities;
      }
      if (!communityCache.length) {
        pageContent.innerHTML = '<section class="people-empty"><div class="placeholder-mark">◎</div>' +
          '<h2>Пока нет разрешённых сообществ</h2><p>Сначала подключи группу через /authorize. ' +
          'После начала работы MIB участники появятся здесь автоматически.</p></section>';
        return;
      }

      const selectedChatId = communityCache.some(group => group.chatId === chatId)
        ? chatId
        : communityCache[0].chatId;
      peopleChatId = selectedChatId;
      const options = communityCache.map(group =>
        '<option value="' + escapeHtml(group.chatId) + '"' +
        (group.chatId === selectedChatId ? " selected" : "") + '>' +
        escapeHtml(group.title) + '</option>'
      ).join("");

      pageContent.innerHTML = '<section class="people-workspace">' +
        '<div class="people-toolbar"><div class="section-kicker">COMMUNITY MEMBERS</div>' +
        '<form id="people-filter-form" class="people-filter-form">' +
          '<label for="people-community-select">Сообщество</label>' +
          '<select id="people-community-select" name="chatId">' + options + '</select>' +
          '<label for="people-search-input">Поиск участника</label>' +
          '<div class="people-search-row"><input id="people-search-input" name="q" type="search" maxlength="80" value="' +
            escapeHtml(peopleQuery) + '" placeholder="Имя, @username или Telegram ID">' +
            '<button type="submit" class="community-action-button is-send">Найти</button></div>' +
        '</form></div>' +
        '<div class="section-header people-list-heading"><div><div class="section-kicker">' +
        (peopleActiveSection === "memory" ? "PERSONALITY MEMORY" : "PEOPLE DIRECTORY") +
        '</div><h2>' + (peopleActiveSection === "memory" ? "Профили и наблюдения" : "Участники сообщества") +
        '</h2></div><span class="section-note">ТОЛЬКО СОХРАНЁННАЯ ПЕРЕПИСКА</span></div>' +
        '<div id="people-list-content" class="people-list-content"><section class="community-loading">' +
        '<span class="entry-loader"><span></span></span><p>Ищем участников…</p></section></div>' +
        '<p class="people-footer-note">Профили формируются только по сообщениям, полученным MIB после начала работы в группе. ' +
        'Чёрный список исключается из каталога и анализа.</p></section>';

      const people = await loadPeopleDirectory(selectedChatId, peopleQuery);
      if (version !== renderVersion || people === null) return;
      peopleDirectoryCache = people;
      const list = document.getElementById("people-list-content");
      if (list) list.innerHTML = renderPeopleList(people);
    } catch (error) {
      if (version !== renderVersion) return;
      pageContent.innerHTML = '<section class="community-empty"><div class="placeholder-mark">!</div>' +
        '<h2>Не удалось открыть каталог</h2><p>' + escapeHtml(error.message) + '</p>' +
        '<button class="community-retry" type="button" data-action="retry-people">Повторить</button></section>';
    }
  }

  function renderProfileRevisionHistory(revisions) {
    if (!Array.isArray(revisions) || !revisions.length) {
      return '<p class="profile-empty-fact">История изменений начнётся с первой новой редакции профиля.</p>';
    }
    const categoryLabels = {
      self_reported: "Собственные слова",
      interests: "Интересы",
      communication_style: "Стиль общения",
      values: "Выраженные ценности",
      observed_behaviors: "Наблюдаемое поведение",
      personality_traits: "Осторожные выводы",
      third_party_opinions: "Мнения других участников",
    };
    return '<div class="profile-revision-list">' + revisions.map(item => {
      const changes = (Array.isArray(item.changes) ? item.changes : []).map(change => {
        const label = categoryLabels[change.category] || change.category;
        if (change.action === "edited") {
          return '<div class="profile-revision-change"><b>' + escapeHtml(label) + ' · исправлено</b>' +
            '<p><span>Было:</span> ' + escapeHtml(change.before) + '</p>' +
            '<p><span>Стало:</span> ' + escapeHtml(change.after) + '</p></div>';
        }
        if (change.action === "removed") {
          return '<div class="profile-revision-change"><b>' + escapeHtml(label) + ' · удалено</b>' +
            '<p>' + escapeHtml(change.before) + '</p></div>';
        }
        return '<div class="profile-revision-change"><b>' + escapeHtml(label) + '</b>' +
          '<p>Добавлено: ' + formatCount(change.added) + ' · удалено: ' + formatCount(change.removed) + '</p></div>';
      }).join("");
      return '<article class="profile-revision-item">' +
        '<div class="profile-revision-heading"><b>Редакция ' + formatCount(item.revision) + '</b>' +
        '<time>' + escapeHtml(formatCommunityDate(item.createdAt)) + '</time></div>' +
        '<div class="profile-revision-source">' + escapeHtml(item.label || "Изменение профиля") + '</div>' +
        (item.note ? '<p class="profile-revision-note">' + escapeHtml(item.note) + '</p>' : '') +
        (changes ? '<div class="profile-revision-changes">' + changes + '</div>' : '') +
        '</article>';
    }).join("") + '</div>';
  }

  function openProfileFactEditor(button, mode) {
    const card = button.closest(".profile-fact, .profile-opinion");
    if (!card) return;
    const existing = card.nextElementSibling;
    if (existing?.classList.contains("profile-edit-form")) existing.remove();

    const category = button.dataset.factCategory || "";
    const factId = button.dataset.factId || "";
    if (!category || !factId) return;
    const currentText = card.querySelector(".profile-fact-text")?.textContent ||
      card.querySelector("p")?.textContent || "";

    const form = document.createElement("form");
    form.className = "profile-edit-form";
    form.dataset.profileEditForm = "true";
    form.dataset.actionType = mode;
    form.dataset.factCategory = category;
    form.dataset.factId = factId;
    form.dataset.chatId = peopleChatId;
    form.dataset.userId = currentProfileUserId;
    form.dataset.expectedRevision = String(currentProfileRevision);

    form.innerHTML = (mode === "edit_fact"
      ? '<div class="profile-edit-title">Исправление формулировки</div>' +
        '<label>Новая формулировка<textarea name="replacementText" rows="3" maxlength="240" required>' +
        escapeHtml(currentText) + '</textarea></label>'
      : '<div class="profile-edit-title">Удаление наблюдения</div>' +
        '<p class="profile-edit-warning">Этот пункт исчезнет из текущего профиля, но останется виден в истории редакций.</p>') +
      '<label>Почему нужно изменить профиль<input name="note" type="text" maxlength="180" required ' +
      'placeholder="Кратко укажи причину"></label>' +
      '<div class="profile-edit-actions">' +
      '<button type="submit" class="community-action-button is-send">' +
      (mode === "edit_fact" ? "Сохранить исправление" : "Подтвердить удаление") + '</button>' +
      '<button type="button" data-action="cancel-profile-edit">Отмена</button></div>' +
      '<p class="profile-edit-status" role="status" aria-live="polite"></p>';

    card.insertAdjacentElement("afterend", form);
    form.querySelector("textarea, input[name=note]")?.focus();
  }

  async function submitProfileEdit(form) {
    const status = form.querySelector(".profile-edit-status");
    const submit = form.querySelector('button[type="submit"]');
    const mode = form.dataset.actionType;
    const note = form.querySelector('input[name="note"]')?.value || "";
    const replacementText = form.querySelector('textarea[name="replacementText"]')?.value || "";
    const payload = {
      action: mode,
      chatId: form.dataset.chatId,
      userId: form.dataset.userId,
      category: form.dataset.factCategory,
      factId: form.dataset.factId,
      expectedRevision: Number(form.dataset.expectedRevision),
      note,
      ...(mode === "edit_fact" ? { replacementText } : {}),
    };

    if (submit) submit.disabled = true;
    if (status) status.textContent = "Сохраняю новую редакцию…";
    try {
      const response = await fetch("/api/control/people", {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await readResponse(response);
      if (response.status === 409) {
        await openPersonMemory(payload.chatId, payload.userId);
        return;
      }
      if (!response.ok || result.data?.ok !== true) {
        const errors = {
          invalid_profile_edit: "Проверь текст и причину изменения. Некоторые личные категории не сохраняются в профиле.",
          profile_fact_not_found: "Этот пункт уже изменился. Обновляю профиль.",
          profile_revision_conflict: "Профиль уже обновлён в другом действии. Обновляю его.",
          participant_not_found: "Участник больше недоступен в каталоге.",
          community_not_found: "Сообщество больше не разрешено.",
        };
        if (response.status === 409 || response.status === 404) {
          await openPersonMemory(payload.chatId, payload.userId);
          return;
        }
        throw new Error(errors[result.data?.error] || "Не удалось сохранить изменение профиля.");
      }
      await openPersonMemory(payload.chatId, payload.userId);
    } catch (error) {
      if (status) status.textContent = error.message || "Не удалось сохранить изменение.";
      if (submit) submit.disabled = false;
    }
  }

  function renderPersonMemory(data, chatId, fromSection, version) {
    if (!data || version !== renderVersion) return;
    const person = data.person;
    const profile = data.profile;
    const learning = data.learning || {};
    currentProfileUserId = person.userId;
    currentProfileRevision = Number(profile.revision || 0);
    const categories = profile.categories || {};
    const opinionFacts = Array.isArray(profile.thirdPartyOpinions) ? profile.thirdPartyOpinions : [];
    const learningLabel = learning.lastProcessedMessageId
      ? "Режим ручного обновления. Контрольная отметка: сообщение № " + learning.lastProcessedMessageId
      : "Режим ручного обновления. Контрольная отметка ещё не создана.";

    document.getElementById("page-kicker").textContent = "CONTROL / PERSONALITY MEMORY";
    document.getElementById("breadcrumb-current").textContent = "ПАМЯТЬ О ЛИЧНОСТЯХ";
    document.getElementById("page-title").textContent = person.displayName;
    document.getElementById("page-description").textContent = "Только сохранённые наблюдения, с указанием оснований и происхождения.";
    document.querySelectorAll(".nav-item[data-section]").forEach(button => {
      const active = button.dataset.section === "memory";
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });

    const categoryMarkup = PROFILE_CATEGORIES.map(category =>
      renderProfileCategory(category, categories[category])
    ).join("");
    const opinionsMarkup = opinionFacts.length
      ? opinionFacts.map(opinion => {
          const actions = opinion.factId
            ? '<div class="profile-fact-actions">' +
              '<button type="button" data-action="edit-profile-fact" data-fact-id="' + escapeHtml(opinion.factId) +
              '" data-fact-category="third_party_opinions">Исправить</button>' +
              '<button type="button" class="is-danger" data-action="remove-profile-fact" data-fact-id="' +
              escapeHtml(opinion.factId) + '" data-fact-category="third_party_opinions">Удалить</button>' +
              '</div>'
            : '';
          const curatorNote = opinion.creatorEdit
            ? '<div class="profile-curator-note">Исправлено Творцом' +
              (opinion.creatorEdit.note ? ': ' + escapeHtml(opinion.creatorEdit.note) : '') + '</div>'
            : '';
          return '<article class="profile-opinion">' +
            '<div class="profile-opinion-heading"><span>МНЕНИЕ ДРУГОГО УЧАСТНИКА</span>' +
            '<b>НЕ ПРОВЕРЕНО</b></div>' +
            '<p>' + escapeHtml(opinion.text) + '</p>' +
            '<div class="profile-opinion-author">Автор: ' + escapeHtml(opinion.author?.displayName || "Участник") +
            (opinion.author?.username ? ' · @' + escapeHtml(opinion.author.username) : "") + '</div>' +
            curatorNote + renderEvidence(opinion.sources) + actions +
          '</article>';
        }).join("")
      : '<p class="profile-empty-fact">Пока нет сохранённых мнений других участников.</p>';

    const revisionHistoryMarkup = renderProfileRevisionHistory(profile.revisionHistory);

    pageContent.innerHTML =
      '<div class="community-detail-toolbar">' +
        '<button class="community-back" type="button" data-action="back-to-people">← К списку участников</button>' +
        '<span class="community-access"><i></i>ПРОФИЛЬ ИЗ СОХРАНЁННОЙ ПЕРЕПИСКИ</span>' +
      '</div>' +
      '<section class="person-profile-panel">' +
        '<div class="person-profile-header"><div class="person-avatar person-avatar-large">' +
          escapeHtml((person.firstName || person.username || "У").slice(0,1).toUpperCase()) +
        '</div><div><div class="section-kicker">PARTICIPANT / ' + escapeHtml(person.userId) + '</div>' +
          '<h2>' + escapeHtml(person.displayName) + '</h2>' +
          '<p>' + (person.username ? '@' + escapeHtml(person.username) + ' · ' : '') +
          formatCount(person.messageCount) + ' сообщений · ' + escapeHtml(formatCommunityDate(person.lastMessageAt)) + '</p>' +
        '</div></div>' +
        '<div class="profile-summary-grid">' +
          '<div class="profile-summary-stat"><span>РЕДАКЦИЯ ПРОФИЛЯ</span><b>' + (profile.revision ? formatCount(profile.revision) : "—") + '</b></div>' +
          '<div class="profile-summary-stat"><span>ПОСЛЕДНЕЕ ОБНОВЛЕНИЕ</span><b>' + escapeHtml(profile.updatedAt ? formatCommunityDate(profile.updatedAt) : "Пока не обновлялся") + '</b></div>' +
          '<div class="profile-summary-stat"><span>РЕЖИМ ОБНОВЛЕНИЯ</span><b class="profile-learning-state">РУЧНОЙ</b></div>' +
        '</div>' +
        '<p class="profile-learning-note">' + escapeHtml(learningLabel) + '.</p>' +
        '<div class="community-detail-divider"></div>' +
        (profile.hasContent
          ? '<div class="section-kicker">WHAT MIB HAS LEARNED</div><h3 class="profile-section-title">Наблюдения о человеке</h3>' +
            '<div class="profile-categories">' + categoryMarkup + '</div>'
          : '<section class="people-empty profile-no-data"><div class="placeholder-mark">⌁</div>' +
            '<h3>Профиль пока не сформирован</h3><p>MIB ещё не накопил достаточно надёжных наблюдений об этом участнике. ' +
            'Профиль появится по мере обычного общения — никаких предположений вместо данных.</p></section>') +
        '<div class="community-detail-divider"></div>' +
        '<section class="profile-opinions-section">' +
          '<div class="section-kicker">THIRD-PARTY OPINIONS</div><h3 class="profile-section-title">Что сообщали другие</h3>' +
          '<p class="profile-category-note">Это чужие мнения, а не подтверждённые факты о человеке. Автор каждого мнения указан отдельно.</p>' +
          opinionsMarkup +
        '</section>' +
        '<div class="community-detail-divider"></div>' +
        '<section class="profile-revisions-section">' +
          '<div class="section-kicker">PROFILE HISTORY</div><h3 class="profile-section-title">История редакций</h3>' +
          '<p class="profile-category-note">Изменения MIB и исправления Творца сохраняются отдельно. Последние редакции показаны сверху.</p>' +
          revisionHistoryMarkup +
        '</section>' +
        '<div class="community-detail-divider"></div>' +
        '<div class="profile-footnote">Профиль независим от обычного срока хранения сообщений. Исходные сообщения могут со временем исчезать по правилам хранения, но сохранённые обобщения остаются. ' +
        'Это текущая редакция профиля, а не окончательная характеристика человека.</div>' +
      '</section>';
  }

  async function openPersonMemory(chatId, userId) {
    const version = ++renderVersion;
    pageContent.innerHTML = '<section class="community-loading"><span class="entry-loader"><span></span></span>' +
      '<p>Открываем профиль участника…</p></section>';
    try {
      const detail = await loadPersonProfile(chatId, userId);
      if (detail === null || version !== renderVersion) return;
      renderPersonMemory(detail, chatId, peopleActiveSection, version);
    } catch (error) {
      if (version !== renderVersion) return;
      pageContent.innerHTML = '<section class="community-empty"><div class="placeholder-mark">!</div>' +
        '<h2>Не удалось открыть профиль</h2><p>' + escapeHtml(error.message) + '</p>' +
        '<button class="community-retry" type="button" data-action="back-to-people">Вернуться к участникам</button></section>';
    }
  }

  async function submitPeopleFilter(form) {
    const chatId = form.querySelector('[name="chatId"]')?.value || "";
    const query = form.querySelector('[name="q"]')?.value || "";
    peopleChatId = chatId;
    peopleQuery = query.trim().slice(0, 80);
    const version = ++renderVersion;
    await renderPeopleWorkspace(peopleActiveSection, version, peopleChatId, peopleQuery);
  }

  function manualRequestStorageKey(chatId) {
    return "mib-control-manual-request:" + String(chatId);
  }

  function readManualRequestId(chatId) {
    try { return window.sessionStorage.getItem(manualRequestStorageKey(chatId)) || ""; }
    catch { return ""; }
  }

  function writeManualRequestId(chatId, requestId) {
    try { window.sessionStorage.setItem(manualRequestStorageKey(chatId), requestId); } catch {}
  }

  function clearManualRequestId(chatId) {
    try { window.sessionStorage.removeItem(manualRequestStorageKey(chatId)); } catch {}
  }

  async function postCommunityAction(payload) {
    let response;
    try {
      response = await fetch("/api/control/communities", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    } catch {
      const isMessage = payload.action === "send_message";
      const error = new Error(isMessage
        ? "Связь оборвалась до подтверждения. Telegram мог уже принять сообщение. Проверь группу, прежде чем создавать новую попытку."
        : "Не удалось подтвердить изменение. Обновляю список, чтобы проверить актуальное состояние.");
      error.code = isMessage ? "delivery_uncertain" : "network_error";
      throw error;
    }
    const result = await readResponse(response);
    if (response.status === 401) {
      showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
      const error = new Error("Сеанс завершён. Войди снова.");
      error.code = "unauthorized";
      throw error;
    }
    if (!response.ok || result.data.ok !== true) {
      const messages = {
        community_not_found: "Это сообщество больше не находится в списке разрешённых.",
        invalid_pause_request: "Не удалось распознать настройку автоматических ответов. Обнови страницу.",
        database_unavailable: "База MIB временно недоступна. Настройка не подтверждена.",
        control_action_unavailable: "Сервер не смог подтвердить действие. Состояние сообщества обновлено; проверь переключатель и повтори попытку.",
        forbidden: "Сервер отклонил действие из-за проверки источника запроса. Перезагрузи панель и войди снова.",
        request_in_progress: "Эта попытка ещё обрабатывается. Нажми «Отправить» ещё раз, чтобы проверить её состояние — повторная отправка не начнётся.",
        community_busy: "В этом сообществе уже выполняется другая ручная отправка. Дождись её подтверждения и затем повтори свою попытку.",
        delivery_uncertain: "Не удалось подтвердить результат. Telegram мог принять сообщение. Сначала проверь группу, прежде чем создавать новую попытку.",
        telegram_rejected: "Telegram явно отклонил сообщение. Оно не было подтверждено как отправленное; можно создать новую попытку.",
        previous_attempt_failed: "Предыдущая попытка была отклонена Telegram. Создай новую попытку, чтобы отправить сообщение ещё раз.",
        request_id_conflict: "Текст изменился после начала попытки. Создай новую попытку для нового текста.",
        control_action_unavailable: "Сервер не подтвердил действие. Для отправки сообщения сначала проверь группу: результат мог остаться неопределённым.",
      };
      const error = new Error(messages[result.data.error] || "Не удалось выполнить действие. Попробуй ещё раз.");
      error.code = result.data.error || "request_failed";
      error.status = response.status;
      error.requestId = typeof result.data.requestId === "string" ? result.data.requestId : "";
      throw error;
    }
    return result.data;
  }

  async function toggleCommunityPause(button) {
    const chatId = button.dataset.chatId || "";
    const group = communityCache.find(item => item.chatId === chatId);
    const feedback = document.getElementById("response-pause-feedback");
    if (!group) {
      if (feedback) feedback.textContent = "Обновляю сведения о сообществе…";
      try {
        const latest = await loadCommunities();
        if (latest !== null) {
          communityCache = latest;
          renderCommunityDetails(chatId);
        }
      } catch (error) {
        const currentFeedback = document.getElementById("response-pause-feedback");
        if (currentFeedback) currentFeedback.textContent = error.message || "Не удалось обновить сообщество.";
      }
      return;
    }

    const nextPaused = group.responsesPaused !== true;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = nextPaused ? "Приостанавливаем…" : "Возобновляем…";
    if (feedback) feedback.textContent = nextPaused
      ? "Приостанавливаем автоматические ответы…"
      : "Возобновляем автоматические ответы…";

    try {
      const result = await postCommunityAction({
        action: "set_response_pause",
        chatId,
        paused: nextPaused,
      });
      group.responsesPaused = result.responsesPaused === true;
      renderCommunityDetails(chatId);
      const currentFeedback = document.getElementById("response-pause-feedback");
      if (currentFeedback) {
        currentFeedback.textContent = group.responsesPaused
          ? "Автоматические ответы приостановлены."
          : "Автоматические ответы возобновлены.";
      }
    } catch (error) {
      // Always reload after a failed acknowledgement. A write may have completed
      // even when the browser did not receive its response.
      let actualPaused = null;
      try {
        const latest = await loadCommunities();
        if (latest !== null) {
          communityCache = latest;
          const latestGroup = latest.find(item => item.chatId === chatId);
          actualPaused = latestGroup ? latestGroup.responsesPaused === true : null;
          renderCommunityDetails(chatId);
        }
      } catch {}

      const currentFeedback = document.getElementById("response-pause-feedback");
      if (currentFeedback) {
        currentFeedback.textContent = actualPaused === nextPaused
          ? "Изменение подтверждено по текущему состоянию сообщества."
          : (error.message || "Не удалось изменить настройку ответов.");
      }
      const currentButton = pageContent.querySelector('[data-action="toggle-pause"]');
      if (currentButton) {
        currentButton.disabled = false;
        currentButton.removeAttribute("aria-busy");
      }
    }
  }

  async function toggleCommunitySlashCommands(button) {
    const chatId = button.dataset.chatId || "";
    const group = communityCache.find(item => item.chatId === chatId);
    if (!group) return;
    const nextEnabled = group.slashCommandsEnabled !== true;
    button.disabled = true;
    const feedback = document.getElementById("slash-commands-feedback");
    if (feedback) feedback.textContent = nextEnabled ? "Включаем реагирование на команды…" : "Отключаем реагирование на команды…";
    try {
      const result = await postCommunityAction({
        action: "set_slash_commands_enabled",
        chatId,
        enabled: nextEnabled,
      });
      group.slashCommandsEnabled = result.slashCommandsEnabled === true;
      renderCommunityDetails(chatId);
    } catch (error) {
      if (error.code === "network_error") {
        try {
          const latest = await loadCommunities();
          if (latest !== null) {
            communityCache = latest;
            renderCommunityDetails(chatId);
            const refreshedFeedback = document.getElementById("slash-commands-feedback");
            if (refreshedFeedback) refreshedFeedback.textContent = "Связь оборвалась во время изменения. Показано фактическое состояние из базы.";
            return;
          }
        } catch {}
      }
      if (feedback) feedback.textContent = error.message;
      button.disabled = false;
    }
  }

  async function sendManualMessage(form) {
    const chatId = form.dataset.chatId || "";
    const textarea = form.querySelector("textarea[name=text]");
    const submitButton = form.querySelector('button[type="submit"]');
    const feedback = document.getElementById("manual-message-feedback");
    const resetButton = document.getElementById("manual-message-reset");
    const text = textarea?.value || "";
    if (!text.trim()) {
      if (feedback) feedback.textContent = "Сначала напиши текст сообщения.";
      return;
    }

    let requestId = form.dataset.requestId || readManualRequestId(chatId);
    if (!requestId) {
      if (!window.crypto?.randomUUID) {
        if (feedback) feedback.textContent = "Браузер не смог создать безопасный идентификатор отправки. Обнови страницу.";
        return;
      }
      requestId = window.crypto.randomUUID();
      form.dataset.requestId = requestId;
      writeManualRequestId(chatId, requestId);
    }

    submitButton.disabled = true;
    resetButton?.classList.add("is-hidden");
    if (feedback) feedback.textContent = "Передаём сообщение в Telegram…";
    try {
      const result = await postCommunityAction({
        action: "send_message",
        chatId,
        requestId,
        text,
      });
      textarea.value = "";
      textarea.readOnly = false;
      form.dataset.requestId = "";
      clearManualRequestId(chatId);
      if (feedback) {
        feedback.textContent = result.duplicate
          ? "Эта попытка уже была отправлена. Повторное сообщение не создавалось. 🖤"
          : "Сообщение отправлено от имени MIB и сохранено в истории. 🖤";
      }
    } catch (error) {
      if (feedback) feedback.textContent = error.message;
      if (error.code === "request_in_progress" && error.requestId) {
        form.dataset.requestId = error.requestId;
        writeManualRequestId(chatId, error.requestId);
        textarea.readOnly = true;
      } else if (error.code === "delivery_uncertain") {
        textarea.readOnly = true;
      }
      if (["delivery_uncertain", "telegram_rejected", "previous_attempt_failed", "request_id_conflict", "control_action_unavailable"].includes(error.code) ||
          (error.status >= 500 && error.code !== "unauthorized")) {
        resetButton?.classList.remove("is-hidden");
      }
    } finally {
      submitButton.disabled = false;
    }
  }

  function resetManualMessageAttempt(form) {
    if (!form) return;
    const chatId = form.dataset.chatId || "";
    const confirmed = window.confirm(
      "Создать новую попытку отправки? Сначала проверь группу: предыдущая попытка могла быть принята Telegram.",
    );
    if (!confirmed) return;
    form.dataset.requestId = "";
    clearManualRequestId(chatId);
    const textarea = form.querySelector("textarea[name=text]");
    if (textarea) textarea.readOnly = false;
    document.getElementById("manual-message-reset")?.classList.add("is-hidden");
    const feedback = document.getElementById("manual-message-feedback");
    if (feedback) feedback.textContent = "Создана новая попытка. Проверь текст перед отправкой.";
  }

  const OPERATIONS_STATUS_LABELS = {
    processing: "В обработке",
    prepared: "Подготовлено",
    delivering: "Доставляется",
    blocked: "Заблокировано",
    queued: "В очереди",
    running: "Выполняется",
    completed: "Завершено",
    sending: "Отправляется",
    sent: "Отправлено",
    failed: "Ошибка",
    ignored: "Пропущено",
  };

  function operationsCount(value) {
    const number = Number(value || 0);
    return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(
      Number.isFinite(number) && number >= 0 ? number : 0
    );
  }

  function operationsDate(value) {
    return value ? formatCommunityDate(value) : "—";
  }

  function operationsStatusBadge(status) {
    const label = OPERATIONS_STATUS_LABELS[status] || "Неизвестно";
    const tone = status === "failed" || status === "blocked"
      ? "is-danger"
      : status === "completed" || status === "sent" || status === "ignored"
        ? "is-complete"
        : "is-active";
    return '<span class="ops-status-badge ' + tone + '">' + escapeHtml(label) + '</span>';
  }

  function renderOperationsStatusStrip(queue) {
    const statuses = queue?.byStatus || {};
    const visible = Object.entries(statuses).filter(([, count]) => Number(count) > 0);
    if (!visible.length) return '<p class="ops-no-states">Активных записей пока нет.</p>';
    return '<div class="ops-status-strip">' + visible.map(([status, count]) =>
      '<span class="ops-state-chip">' + operationsStatusBadge(status) +
      '<b>' + operationsCount(count) + '</b></span>'
    ).join("") + '</div>';
  }

  function renderIncomingTaskRows(items) {
    if (!items.length) return '<div class="ops-empty">Нет недавних входящих задач.</div>';
    return '<div class="ops-row-list">' + items.map(item => {
      const deadline = item.deliveryDeadlineAt || item.processingDeadlineAt || item.nextAttemptAt;
      const details = [
        "Попыток: " + item.attemptCount,
        "Изменено: " + operationsDate(item.updatedAt),
        deadline ? "Дедлайн: " + operationsDate(deadline) : "",
        item.hasError ? "Есть сохранённая ошибка" : "",
      ].filter(Boolean).join(" · ");
      return '<article class="ops-row">' +
        '<div class="ops-row-main"><div class="ops-row-title"><b>Update #' + escapeHtml(item.updateId) + '</b>' +
        operationsStatusBadge(item.status) + '</div><span>' + escapeHtml(item.communityTitle) + '</span>' +
        '<small>' + escapeHtml(details) + '</small></div>' +
        '<span class="ops-row-id">ID ' + escapeHtml(item.chatId) + '</span></article>';
    }).join("") + '</div>';
  }

  function renderHistoryJobRows(items) {
    if (!items.length) return '<div class="ops-empty">Задач анализа истории пока нет.</div>';
    return '<div class="ops-row-list">' + items.map(item => {
      const delivery = Number(item.expectedParts) > 0
        ? "Доставлено частей: " + operationsCount(item.deliveredParts) + " из " + operationsCount(item.expectedParts)
        : "Доставка ещё не началась";
      const details = [
        "Сообщений в анализе: " + operationsCount(item.messageCount),
        "Попыток запуска: " + operationsCount(item.workflowStartAttempts),
        delivery,
        "Изменено: " + operationsDate(item.updatedAt),
      ].join(" · ");
      return '<article class="ops-row">' +
        '<div class="ops-row-main"><div class="ops-row-title"><b>Анализ · ' +
        escapeHtml(item.jobId.slice(0, 8)) + '</b>' + operationsStatusBadge(item.status) + '</div>' +
        '<span>' + escapeHtml(item.communityTitle) + '</span><small>' + escapeHtml(details) + '</small>' +
        (item.errorCode ? '<span class="ops-error-code">Код: ' + escapeHtml(item.errorCode) + '</span>' : '') +
        '</div><span class="ops-row-id">ID ' + escapeHtml(item.chatId) + '</span></article>';
    }).join("") + '</div>';
  }

  function renderFailureNotificationRows(items) {
    if (!items.length) return '<div class="ops-empty">Уведомлений об ошибках нет.</div>';
    return '<div class="ops-row-list">' + items.map(item => {
      const when = item.sentAt || item.nextAttemptAt || item.claimedAt;
      const details = [
        "Попыток: " + operationsCount(item.attempts),
        "Обновлено: " + operationsDate(item.updatedAt),
        item.sentAt ? "Отправлено: " + operationsDate(item.sentAt) : "Следующая попытка: " + operationsDate(when),
        item.hasError ? "Последняя отправка завершилась ошибкой" : "",
      ].filter(Boolean).join(" · ");
      return '<article class="ops-row">' +
        '<div class="ops-row-main"><div class="ops-row-title"><b>Уведомление · ' +
        escapeHtml(item.jobId.slice(0, 8)) + '</b>' + operationsStatusBadge(item.status) + '</div>' +
        '<span>' + escapeHtml(item.communityTitle) + '</span><small>' + escapeHtml(details) + '</small></div>' +
        '<span class="ops-row-id">ID ' + escapeHtml(item.chatId) + '</span></article>';
    }).join("") + '</div>';
  }

  function renderBlockedDeliveryRows(items) {
    if (!items.length) {
      return '<div class="ops-empty">Заблокированных ответов нет.</div>';
    }
    return '<div class="ops-blocked-list">' + items.map(item => {
      const remaining = Math.max(0, item.totalParts - item.completedParts);
      const details = [
        "Подтверждено частей: " + item.completedParts + " из " + item.totalParts,
        "Принято Telegram: " + item.acceptedParts,
        "Попыток: " + item.attemptCount,
        "Обновлено: " + operationsDate(item.updatedAt),
      ].join(" · ");
      return '<article class="ops-blocked-card">' +
        '<div class="ops-blocked-main"><div class="ops-row-title"><b>Update #' +
        escapeHtml(item.updateId) + '</b><span class="ops-status-badge is-danger">Требует решения</span></div>' +
        '<span>' + escapeHtml(item.communityTitle) +
        (item.commandName ? ' · /' + escapeHtml(item.commandName) : '') + '</span>' +
        '<small>' + escapeHtml(details) + '</small>' +
        '<p>Осталось фрагментов: ' + operationsCount(remaining) +
        '. У самого первого неподтверждённого фрагмента возможен дубль, если Telegram уже принял его до потери подтверждения.</p></div>' +
        '<div class="ops-blocked-actions">' +
        '<button class="ops-action-button is-retry" type="button" data-action="retry-blocked-delivery" data-update-id="' +
        escapeHtml(item.updateId) + '">Повторить</button>' +
        '<button class="ops-action-button is-cancel" type="button" data-action="cancel-blocked-delivery" data-update-id="' +
        escapeHtml(item.updateId) + '">Отменить остаток</button></div></article>';
    }).join("") + '</div>';
  }

  const OPERATIONS_EVENT_LABELS = {
    task_created: "Входящая задача создана",
    status_changed: "Статус изменён",
    delivery_progress: "Фрагмент ответа подтверждён",
    retry_scheduled: "Запланирован повтор",
    attempt_incremented: "Началась новая попытка",
    job_created: "Анализ поставлен в очередь",
    workflow_start_attempted: "Попытка запуска анализа",
    result_part_delivered: "Часть отчёта доставлена",
    notification_created: "Создано уведомление о сбое",
    telegram_delivery_retried: "Творец вернул ответ в очередь",
    telegram_delivery_cancelled: "Творец отменил остаток ответа",
    community_responses_paused: "Ответы сообщества приостановлены",
    community_responses_resumed: "Ответы сообщества возобновлены",
    manual_message_sent: "Творец отправил сообщение от имени MIB",
    manual_message_failed: "Ручная отправка завершилась ошибкой",
    manual_message_uncertain: "Результат ручной отправки не подтверждён",
    command_reply_updated: "Творец изменил реплику команды",
  };

  function operationEventSourceLabel(source) {
    const labels = {
      telegram_update: "ВХОДЯЩИЙ TELEGRAM",
      history_job: "АНАЛИЗ ИСТОРИИ",
      history_notification: "УВЕДОМЛЕНИЕ",
      control: "ДЕЙСТВИЕ ТВОРЦА",
    };
    return labels[source] || "СИСТЕМА";
  }

  function renderOperationEventRows(events) {
    if (!events.length) return "";
    return events.map(event => {
      const details = [];
      if (event.fromStatus || event.toStatus) {
        details.push((event.fromStatus ? (OPERATIONS_STATUS_LABELS[event.fromStatus] || event.fromStatus) : "—") +
          " → " + (OPERATIONS_STATUS_LABELS[event.toStatus] || event.toStatus || "—"));
      }
      if (event.progressTotal !== null && event.progressTotal !== undefined) {
        details.push("Фрагменты: " + event.progressCompleted + " / " + event.progressTotal);
      }
      if (event.attemptCount !== null && event.attemptCount !== undefined) {
        details.push("Попытка: " + event.attemptCount);
      }
      if (event.scheduledAt) details.push("Следующий запуск: " + operationsDate(event.scheduledAt));
      if (event.hasError) details.push("Есть ошибка");
      const entity = event.entityId
        ? '<span class="ops-event-entity">#' + escapeHtml(event.entityId) + '</span>'
        : "";
      return '<article class="ops-event-row">' +
        '<div class="ops-event-marker" aria-hidden="true"></div>' +
        '<div class="ops-event-main"><div class="ops-event-topline"><span>' +
        escapeHtml(operationEventSourceLabel(event.source)) + '</span><time>' +
        escapeHtml(operationsDate(event.createdAt)) + '</time></div>' +
        '<b>' + escapeHtml(OPERATIONS_EVENT_LABELS[event.eventType] || "Операция MIB") + '</b>' +
        '<span class="ops-event-community">' + escapeHtml(event.communityTitle || "Служебное событие") +
        (event.actorIsCreator ? " · Творец" : "") + '</span>' +
        (details.length ? '<small>' + escapeHtml(details.join(" · ")) + '</small>' : '') +
        '</div><div class="ops-event-side">' + entity +
        '<span>СОБЫТИЕ ' + escapeHtml(event.id) + '</span></div></article>';
    }).join("");
  }

  async function loadMoreOperationEvents(button) {
    const cursor = button?.dataset.cursor || "";
    if (!cursor || button.disabled) return;
    button.disabled = true;
    button.textContent = "Загружаем…";
    try {
      const page = await loadOperations(cursor);
      if (page === null) return;
      const list = document.getElementById("operations-journal-list");
      if (list) list.insertAdjacentHTML("beforeend", renderOperationEventRows(page.events || []));
      operationsJournalCursor = page.nextEventCursor || null;
      const moreButton = document.getElementById("operations-load-more");
      if (moreButton) {
        if (!page.hasMoreEvents || !operationsJournalCursor) {
          moreButton.remove();
        } else {
          moreButton.dataset.cursor = operationsJournalCursor;
          moreButton.disabled = false;
          moreButton.textContent = "Показать более ранние события";
        }
      }
    } catch {
      button.disabled = false;
      button.textContent = "Не удалось загрузить · повторить";
    }
  }

  async function performBlockedDeliveryAction(button, action) {
    const updateId = button?.dataset.updateId || "";
    if (!/^\d{1,20}$/.test(updateId)) return;
    const confirmed = action === "retry_blocked_delivery"
      ? window.confirm(
          "Продолжить доставку с первого неподтверждённого фрагмента? Уже подтверждённые части не повторятся. Но Telegram мог принять последний фрагмент до потери подтверждения, поэтому именно он может прийти повторно. Продолжить?",
        )
      : window.confirm(
          "Отменить все оставшиеся фрагменты этого ответа? Уже доставленные сообщения останутся в чате. Очередь сможет перейти к следующей задаче.",
        );
    if (!confirmed) return;

    button.disabled = true;
    button.textContent = action === "retry_blocked_delivery" ? "Возвращаем…" : "Отменяем…";
    try {
      const response = await fetch("/api/control/operations", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action, updateId }),
      });
      const result = await readResponse(response);
      if (response.status === 401) {
        showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
        return;
      }
      const messages = {
        processing_busy: "MIB сейчас выполняет другую операцию. Действие не применено — попробуй ещё раз после освобождения очереди.",
        not_oldest_blocked_task: "Сначала нужно решить самую раннюю заблокированную доставку.",
        not_blocked_or_not_authorized: "Задача больше не доступна или уже изменила состояние.",
        state_changed: "Состояние задачи изменилось. Обнови журнал.",
      };
      if (!response.ok || result.data.ok !== true) {
        throw new Error(messages[result.data.error] || "Не удалось выполнить действие доставки.");
      }
      operationsNotice = action === "retry_blocked_delivery"
        ? (result.data.recovery?.completed
            ? "Ответ продолжил доставку и был завершён."
            : "Ответ возвращён в очередь. Доставка продолжится, когда освободится слот MIB.")
        : "Оставшиеся фрагменты отменены. Очередь может продолжить работу.";
      await renderPage("delivery");
    } catch (error) {
      operationsNotice = error.message || "Не удалось выполнить действие.";
      await renderPage("delivery");
    }
  }

  function renderOperations(snapshot) {
    const summary = snapshot.summary || {};
    const incoming = summary.incoming || { total: "0", byStatus: {} };
    const history = summary.history || { total: "0", byStatus: {} };
    const notifications = summary.notifications || { total: "0", byStatus: {} };
    const lock = summary.processingLock || {};
    const activeIncoming = ["processing", "prepared", "delivering"]
      .reduce((sum, status) => sum + Number(incoming.byStatus?.[status] || 0), 0);
    const activeHistory = ["queued", "running", "completed", "sending"]
      .reduce((sum, status) => sum + Number(history.byStatus?.[status] || 0), 0);
    const activeNotifications = Number(notifications.byStatus?.pending || 0) +
      Number(notifications.byStatus?.sending || 0);

    operationsJournalCursor = snapshot.nextEventCursor || null;
    const notice = operationsNotice
      ? '<div class="ops-action-notice" role="status">' + escapeHtml(operationsNotice) + '</div>'
      : "";
    operationsNotice = "";
    const blocked = Array.isArray(snapshot.blockedDeliveries) ? snapshot.blockedDeliveries : [];
    const events = Array.isArray(snapshot.events) ? snapshot.events : [];

    return '<section class="operations-workspace">' +
      notice +
      '<div class="operations-toolbar"><div><div class="section-kicker">LIVE OPERATIONS</div>' +
      '<h2>Состояние системы</h2><p>Снимок очередей из Neon. Обновлено: ' +
      escapeHtml(operationsDate(snapshot.generatedAt)) + '</p></div>' +
      '<button class="community-action-button is-send" type="button" data-action="refresh-operations">Обновить ↻</button></div>' +
      '<div class="ops-metrics-grid">' +
        '<article class="ops-metric"><span>ВХОДЯЩИЕ ЗАДАЧИ</span><b>' + operationsCount(incoming.total) + '</b><small>Активны: ' + operationsCount(activeIncoming) + '</small></article>' +
        '<article class="ops-metric"><span>АНАЛИЗ ИСТОРИИ</span><b>' + operationsCount(history.total) + '</b><small>В работе: ' + operationsCount(activeHistory) + '</small></article>' +
        '<article class="ops-metric"><span>УВЕДОМЛЕНИЯ ОБ ОШИБКАХ</span><b>' + operationsCount(notifications.total) + '</b><small>Ожидают: ' + operationsCount(activeNotifications) + '</small></article>' +
        '<article class="ops-metric"><span>ПАМЯТЬ О ЛИЧНОСТЯХ</span><b>РУЧНОЙ РЕЖИМ</b><small>Обновление по запросу Творца</small></article>' +
      '</div>' +
      '<section class="ops-section ops-blocked-section"><div class="section-header"><div><div class="section-kicker">CREATOR ACTION REQUIRED</div><h2>Заблокированные доставки</h2></div><span class="section-note">ПОВТОР ИЛИ ОТМЕНА</span></div>' +
        renderBlockedDeliveryRows(blocked) +
        '<p class="ops-blocked-note">Повтор продолжает ответ с первого неподтверждённого фрагмента. При неопределённом подтверждении Telegram возможен дубль одного фрагмента; решение остаётся за Творцом.</p>' +
      '</section>' +
      '<div class="ops-system-state"><span class="live-dot"></span>' +
        (lock.active ? "Глобальный слот обработки занят" : "Глобальный слот обработки свободен") +
        (lock.active && lock.expiresAt ? '<small>Срок аренды до ' + escapeHtml(operationsDate(lock.expiresAt)) + '</small>' : '') +
      '</div>' +
      '<section class="ops-section"><div class="section-header"><div><div class="section-kicker">INCOMING / TELEGRAM</div><h2>Входящие обновления</h2></div><span class="section-note">СОСТОЯНИЯ И ДЕДЛАЙНЫ</span></div>' +
        renderOperationsStatusStrip(incoming) + renderIncomingTaskRows(snapshot.incomingTasks || []) +
      '</section>' +
      '<section class="ops-section"><div class="section-header"><div><div class="section-kicker">HISTORY / WORKFLOWS</div><h2>Анализ истории</h2></div><span class="section-note">ПРОГРЕСС ДОСТАВКИ</span></div>' +
        renderOperationsStatusStrip(history) + renderHistoryJobRows(snapshot.historyJobs || []) +
      '</section>' +
      '<section class="ops-section"><div class="section-header"><div><div class="section-kicker">DELIVERY / NOTIFICATIONS</div><h2>Уведомления о сбоях</h2></div><span class="section-note">ПОВТОРНЫЕ ПОПЫТКИ</span></div>' +
        renderOperationsStatusStrip(notifications) + renderFailureNotificationRows(snapshot.failureNotifications || []) +
      '</section>' +
      '<section class="ops-section ops-journal-section"><div class="section-header"><div><div class="section-kicker">DURABLE EVENT LOG</div><h2>Журнал операций</h2></div><span class="section-note">СОБЫТИЯ ИЗ POSTGRES</span></div>' +
        '<div id="operations-journal-list" class="ops-event-list">' +
          (events.length ? renderOperationEventRows(events) : '<div class="ops-empty">Событий пока нет. Новые действия и переходы состояний будут фиксироваться автоматически.</div>') +
        '</div>' +
        (snapshot.hasMoreEvents && operationsJournalCursor
          ? '<button id="operations-load-more" class="ops-load-more-button" type="button" data-action="load-more-operations" data-cursor="' + escapeHtml(operationsJournalCursor) + '">Показать более ранние события</button>'
          : '') +
      '</section>' +
      '<p class="ops-footer-note">Панель показывает служебные переходы состояния и действия Творца. Тексты запросов, результаты Gemini и сырые ошибки не записываются в журнал.</p>' +
      '<p class="ops-footer-note">Повтор и отмена доступны только для заблокированных ответов. Восстановление остальных очередей продолжает выполнять штатный планировщик MIB; их ручной запуск пока не открыт в панели.</p>' +
    '</section>';
  }

  async function loadSecurity() {
    const response = await fetch("/api/control/security", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    const result = await readResponse(response);
    if (response.status === 401) {
      showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
      return null;
    }
    if (!response.ok || result.data.ok !== true || !Array.isArray(result.data.sessions)) {
      throw new Error("Не удалось загрузить состояние безопасности.");
    }
    return result.data;
  }

  async function submitSecurityAction(payload) {
    const response = await fetch("/api/control/security", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await readResponse(response);
    if (response.status === 401) {
      showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
      throw new Error("Сеанс завершён.");
    }
    if (!response.ok || result.data.ok !== true) {
      const messages = {
        invalid_session_id: "Нельзя завершить текущий сеанс или неверно указан идентификатор.",
        session_not_found: "Сеанс уже завершён или больше не существует.",
        invalid_setting: "Значение настройки находится вне допустимого диапазона.",
      };
      throw new Error(messages[result.data.error] || "Не удалось выполнить действие.");
    }
    return result.data;
  }

  function serviceStatusLabel(status) {
    if (status === "ok") return "РАБОТАЕТ";
    if (status === "not_configured") return "НЕ НАСТРОЕНО";
    if (status === "error") return "ПРОБЛЕМА";
    return "НЕТ ДАННЫХ";
  }

  function renderSecurity(snapshot) {
    const services = snapshot.services || {};
    const serviceCards = [
      ["База данных Neon", services.database || {}],
      ["Gemini", services.gemini || {}],
      ["Telegram webhook", services.telegram || {}],
      ["Фоновые очереди", services.queues || {}],
    ];
    const serviceMarkup = serviceCards.map(([label, service]) =>
      '<article class="security-service-card">' +
        '<div class="section-kicker">SYSTEM / STATUS</div>' +
        '<h3>' + escapeHtml(label) + '</h3>' +
        '<span class="security-status is-' + escapeHtml(service.status || "unknown") + '">' + escapeHtml(serviceStatusLabel(service.status)) + '</span>' +
        (service.model ? '<small>Модель: ' + escapeHtml(service.model) + '</small>' : '') +
        (service.pendingUpdates != null ? '<small>Ожидают обработки в Telegram: ' + formatCount(service.pendingUpdates) + '</small>' : '') +
        (service.incomingPending != null ? '<small>Входящие: ' + formatCount(service.incomingPending) + '</small>' : '') +
        (service.historyPending != null ? '<small>Анализ истории: ' + formatCount(service.historyPending) + '</small>' : '') +
        (service.notificationsPending != null ? '<small>Уведомления: ' + formatCount(service.notificationsPending) + '</small>' : '') +
        (service.generation ? '<small>Проверка генерации: ' + (service.generation.ok ? "OK" : service.generation.skipped ? "пропущена" : "ошибка") + '</small>' : '') +
      '</article>'
    ).join("");

    const sessions = snapshot.sessions || [];
    const sessionMarkup = sessions.length
      ? sessions.map(item =>
          '<article class="security-session-card">' +
            '<div class="security-session-main">' +
              '<div class="security-session-top"><b>' + (item.isCurrent ? "Этот браузер" : "Активный сеанс") + '</b>' +
              (item.isCurrent ? '<span class="security-current-label">ТЕКУЩИЙ</span>' : '') + '</div>' +
              '<span>' + escapeHtml(item.userAgent || "Браузер не сообщил название устройства") + '</span>' +
              '<small>Создан: ' + escapeHtml(formatCommunityDate(item.createdAt)) + ' · истекает: ' + escapeHtml(formatCommunityDate(item.expiresAt)) + '</small>' +
            '</div>' +
            (!item.isCurrent ? '<button class="security-action-button is-danger" type="button" data-action="revoke-control-session" data-session-id="' + escapeHtml(item.sessionId) + '">Завершить сеанс</button>' : '') +
          '</article>'
        ).join("")
      : '<p class="security-empty">Активных сеансов не найдено.</p>';

    const settings = snapshot.settings || {};
    const settingMarkup = Object.entries(settings).map(([key, setting]) =>
      '<article class="security-setting-card" data-setting-card="' + escapeHtml(key) + '">' +
        '<div><div class="section-kicker">GLOBAL / ' + escapeHtml(key.toUpperCase()) + '</div>' +
        '<h3>' + escapeHtml(setting.label) + '</h3><p>' + escapeHtml(setting.description) + '</p></div>' +
        '<div class="security-setting-control">' +
          '<label><span>Значение (' + escapeHtml(setting.unit || "") + ')</span>' +
          '<input type="number" inputmode="numeric" step="1" min="' + Number(setting.min) + '" max="' + Number(setting.max) + '" value="' + Number(setting.value) + '" data-setting-value></label>' +
          '<button class="security-action-button" type="button" data-action="save-global-setting" data-setting-key="' + escapeHtml(key) + '">Сохранить</button>' +
        '</div>' +
        '<small class="security-setting-range">Допустимо: ' + Number(setting.min) + '–' + Number(setting.max) + '. Стандарт: ' + Number(setting.defaultValue) + '.</small>' +
        '<p class="security-setting-status" data-setting-status aria-live="polite"></p>' +
      '</article>'
    ).join("");

    const otherSessions = sessions.filter(item => !item.isCurrent).length;
    return '<section class="security-workspace">' +
      '<section class="security-section"><div class="section-header"><div><div class="section-kicker">LIVE / HEALTH</div><h2>Состояние компонентов</h2></div><button class="community-action-button" type="button" data-action="retry-security">Обновить</button></div>' +
      '<div class="security-service-grid">' + serviceMarkup + '</div>' +
      '<p class="security-footnote">Проверка Gemini выполняет короткий диагностический запрос. Секретные ключи, токен бота и адрес webhook не отображаются.</p></section>' +
      '<section class="security-section"><div class="section-header"><div><div class="section-kicker">ACCESS / SESSIONS</div><h2>Активные сеансы</h2></div>' +
      (otherSessions ? '<button class="security-action-button is-danger" type="button" data-action="revoke-other-control-sessions">Завершить остальные (' + formatCount(otherSessions) + ')</button>' : '') +
      '</div><div class="security-session-list">' + sessionMarkup + '</div>' +
      '<p class="security-footnote">Каждый вход хранится на сервере. Отозванный сеанс перестаёт проходить проверку даже при наличии старой cookie.</p></section>' +
      '<section class="security-section"><div class="section-header"><div><div class="section-kicker">GLOBAL / BEHAVIOR</div><h2>Глобальные настройки</h2></div></div>' +
      '<div class="security-settings-grid">' + settingMarkup + '</div>' +
      '<p class="security-footnote">Настройки ограничены безопасными диапазонами. Политика хранения истории, права доступа, busy-lock и правила доставки здесь не меняются.</p></section>' +
      '</section>';
  }

  async function performSecurityAction(button, payload, successText) {
    if (!button || button.disabled) return;
    button.disabled = true;
    const previous = button.textContent;
    button.textContent = "Выполняем…";
    try {
      await submitSecurityAction(payload);
      await renderPage("security");
      if (successText) {
        const notice = document.createElement("p");
        notice.className = "security-action-result";
        notice.textContent = successText;
        pageContent.prepend(notice);
      }
    } catch (error) {
      button.textContent = error.message || "Ошибка";
      button.disabled = false;
      return;
    }
    button.textContent = previous;
    button.disabled = false;
  }

  async function saveGlobalSetting(button) {
    const card = button?.closest("[data-setting-card]");
    const input = card?.querySelector("[data-setting-value]");
    const status = card?.querySelector("[data-setting-status]");
    const key = button?.dataset.settingKey || "";
    if (!card || !input || !status || !key || button.disabled) return;
    const value = Number(input.value);
    if (input.value.trim() === "" || !Number.isSafeInteger(value) || value < Number(input.min) || value > Number(input.max)) {
      status.textContent = "Укажи целое число в допустимом диапазоне.";
      return;
    }
    button.disabled = true;
    status.textContent = "Сохраняем…";
    try {
      await submitSecurityAction({ action: "save_setting", key, value });
      status.textContent = "Настройка сохранена.";
    } catch (error) {
      status.textContent = error.message || "Не удалось сохранить настройку.";
    } finally {
      button.disabled = false;
    }
  }


  function stopChatPolling() {
    if (chatPollTimer) clearInterval(chatPollTimer);
    chatPollTimer = null;
    chatPollBusy = false;
  }

  function formatChatTime(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Kyiv",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date).replace(".", "");
  }

  function renderChatList(communities) {
    if (!communities.length) {
      return '<section class="community-empty"><div class="placeholder-mark">✉</div>' +
        '<h2>Нет доступных чатов</h2><p>Разрешённые группы появятся здесь автоматически после подключения MIB.</p></section>';
    }
    const cards = communities.map(group =>
      '<button class="chat-list-card" type="button" data-chat-open="' + escapeHtml(group.chatId) + '">' +
        '<span class="chat-list-avatar">◈</span><span class="chat-list-main">' +
          '<b>' + escapeHtml(group.title) + '</b><small>' + formatCount(group.messageCount) +
          ' сообщений · ' + formatCount(group.participantCount) + ' участников</small>' +
          '<small class="chat-list-time">Активность: ' + escapeHtml(formatCommunityDate(group.lastMessageAt)) + '</small>' +
        '</span><span class="chat-list-arrow">↗</span></button>'
    ).join("");
    return '<section class="chat-list-section"><div class="section-header"><div>' +
      '<div class="section-kicker">AUTHORIZED CHATS</div><h2>Выбери чат</h2></div>' +
      '<span class="section-note">' + formatCount(communities.length) + ' ДОСТУПНО</span></div>' +
      '<div class="chat-list-grid">' + cards + '</div></section>';
  }

  async function fetchChatMessages(chatId, options = {}) {
    const params = new URLSearchParams({ chatId, limit: String(options.limit || 60) });
    if (options.after) params.set("after", options.after);
    if (options.before) params.set("before", options.before);
    const response = await fetch("/api/control/chat?" + params.toString(), {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    const result = await readResponse(response);
    if (response.status === 401) {
      showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
      return null;
    }
    if (!response.ok || result.data.ok !== true || !Array.isArray(result.data.messages)) {
      const messages = {
        community_not_found: "Этот чат больше не разрешён для MIB.",
        chat_history_unavailable: "Не удалось загрузить историю чата.",
      };
      throw new Error(messages[result.data.error] || "Не удалось получить сообщения.");
    }
    return result.data;
  }

  function renderChatMedia(media) {
    if (!media?.url) return "";
    const url = escapeHtml(media.url);
    const label = escapeHtml(media.label || "Вложение");
    const fileName = escapeHtml(media.fileName || label);
    if (media.type === "photo" || media.type === "sticker") {
      return '<a class="chat-media-image-link" href="' + url + '" target="_blank" rel="noopener">' +
        '<img class="chat-media-image" src="' + url + '" alt="' + label + '" loading="lazy"></a>';
    }
    if (media.type === "video" || media.type === "animation" || media.type === "video_note") {
      return '<video class="chat-media-video" controls playsinline preload="metadata" src="' + url + '"></video>';
    }
    if (media.type === "audio" || media.type === "voice") {
      return '<audio class="chat-media-audio" controls preload="metadata" src="' + url + '"></audio>';
    }
    const size = Number(media.fileSize) > 0
      ? " · " + formatCount(Math.round(Number(media.fileSize) / 1024)) + " КБ"
      : "";
    return '<a class="chat-media-file" href="' + url + '" target="_blank" rel="noopener">' +
      '<span class="chat-media-file-icon">↓</span><span><b>' + fileName + '</b><small>' +
      label + size + '</small></span></a>';
  }

  function renderChatMessage(message) {
    const own = message.senderType === "bot";
    const reply = message.reply
      ? '<div class="chat-reply-preview"><b>' + escapeHtml(message.reply.author) +
        '</b><span>' + escapeHtml(message.reply.text).slice(0, 180) + '</span></div>'
      : message.replyToMessageId
        ? '<div class="chat-reply-missing">Ответ на сообщение #' + escapeHtml(message.replyToMessageId) + '</div>'
        : "";
    const media = renderChatMedia(message.media);
    const edited = message.edited ? '<i>изменено</i>' : "";
    const messageId = escapeHtml(message.messageId);
    const placeholderTexts = new Set([
      "[Фото]", "[Видео]", "[GIF]", "[Аудио]", "[Голосовое сообщение]",
      "[Видеосообщение]", "[Файл]", "[Стикер]",
    ]);
    const displayText = message.text && !(message.media && placeholderTexts.has(message.text))
      ? '<div class="chat-message-text">' + escapeHtml(message.text) + '</div>'
      : "";
    const reactionPicker = CHAT_REACTION_EMOJIS.map(emoji =>
      '<button class="chat-reaction-option" type="button" data-chat-reaction-emoji="' +
      escapeHtml(emoji) + '" data-chat-reaction-message-id="' + messageId +
      '" aria-label="Поставить реакцию ' + escapeHtml(emoji) + '">' + escapeHtml(emoji) + '</button>'
    ).join("");
    const currentReaction = message.botReaction
      ? '<button class="chat-reaction-current" type="button" data-chat-reaction-clear-id="' +
        messageId + '" aria-label="Снять реакцию MIB ' + escapeHtml(message.botReaction) +
        '" title="Нажми, чтобы снять реакцию">' + escapeHtml(message.botReaction) + '<small>MIB</small></button>'
      : "";
    const reactionControls = '<div class="chat-reaction-controls">' + currentReaction +
      '<button class="chat-reaction-toggle" type="button" data-chat-reaction-toggle-id="' +
      messageId + '" aria-expanded="false" aria-label="Поставить реакцию">☺</button>' +
      '<div class="chat-reaction-picker is-hidden" data-chat-reaction-picker-id="' + messageId +
      '">' + reactionPicker + '</div></div>';
    return '<article class="chat-message ' + (own ? "is-mib" : "is-user") +
      '" id="chat-message-' + messageId + '" data-chat-message-id="' + messageId + '">' +
      '<div class="chat-message-bubble">' +
        '<div class="chat-message-meta"><b>' + escapeHtml(message.author) + '</b><time>' +
          escapeHtml(formatChatTime(message.date)) + '</time></div>' +
        reply +
        (media ? '<div class="chat-message-media">' + media + '</div>' : "") +
        displayText +
        '<div class="chat-message-actions"><span>' + edited + '</span>' +
          '<button type="button" data-chat-reply-id="' + messageId +
          '" data-chat-reply-author="' + escapeHtml(message.author) + '" data-chat-reply-text="' +
          escapeHtml(message.text).slice(0, 240) + '">Ответить</button></div>' +
        reactionControls +
      '</div></article>';
  }

  function renderChatConversation(chatId, group) {
    const chatVersion = ++chatPageVersion;
    chatActiveId = chatId;
    chatReplyTarget = null;
    chatMessages = [];
    pageContent.innerHTML = '<section class="chat-loading"><span class="entry-loader"><span></span></span>' +
      '<p>Открываем историю ' + escapeHtml(group?.title || "чата") + '…</p></section>';
    void (async () => {
      try {
        const result = await fetchChatMessages(chatId);
        if (chatVersion !== chatPageVersion || !result) return;
        chatMessages = result.messages;
        chatHasMore = result.hasMore;
        document.getElementById("page-title").textContent = group?.title || "Чат";
        document.getElementById("page-description").textContent =
          "Сообщения обновляются автоматически. Все отправленные сообщения появляются от имени MIB.";
        const back = '<div class="chat-toolbar"><button class="community-back" type="button" data-action="back-to-chat-list">← Все чаты</button>' +
          '<span class="chat-live-indicator"><i></i>ОБНОВЛЕНИЕ КАЖДЫЕ 2,5 СЕК.</span></div>';
        const older = chatHasMore ? '<button class="chat-load-older" type="button" data-action="chat-load-older">Загрузить предыдущие сообщения</button>' : "";
        const messages = chatMessages.length
          ? chatMessages.map(renderChatMessage).join("")
          : '<div class="chat-empty-history">В сохранённой истории пока нет сообщений.</div>';
        pageContent.innerHTML = back +
          '<section class="chat-conversation-panel"><div class="chat-timeline" id="chat-timeline">' +
            older + '<div class="chat-message-list" id="chat-message-list">' + messages + '</div>' +
          '</div><form class="chat-composer" id="creator-chat-form" data-chat-id="' + escapeHtml(chatId) + '">' +
            '<div class="chat-reply-banner is-hidden" id="chat-reply-banner"><span><b id="chat-reply-name"></b><small id="chat-reply-text"></small></span>' +
              '<button type="button" data-action="chat-clear-reply" aria-label="Отменить ответ">×</button></div>' +
            '<div class="chat-composer-row"><button class="chat-attach-button" type="button" data-action="chat-attach" aria-label="Прикрепить файл">＋</button>' +
              '<input type="file" id="chat-file-input" class="is-hidden" accept="image/*,video/*,audio/*,.pdf,.txt,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx">' +
              '<textarea name="text" rows="1" maxlength="3500" placeholder="Сообщение от имени MIB…" aria-label="Текст сообщения"></textarea>' +
              '<button class="chat-send-button" type="submit" aria-label="Отправить"><span>➤</span></button></div>' +
            '<div class="chat-composer-bottom"><span id="chat-composer-feedback">Сообщения отправляются от имени MIB.</span>' +
              '<span id="chat-file-selected"></span><span>Файл до 3,8 МБ</span></div>' +
          '</form></section>';
        bindCreatorChatComposer();
        const timeline = document.getElementById("chat-timeline");
        timeline.scrollTop = timeline.scrollHeight;
        stopChatPolling();
        chatPollTimer = setInterval(() => void pollChatMessages(chatVersion), 2500);
      } catch (error) {
        if (chatVersion !== chatPageVersion) return;
        pageContent.innerHTML = '<section class="community-empty"><div class="placeholder-mark">!</div><h2>Не удалось открыть чат</h2>' +
          '<p>' + escapeHtml(error.message) + '</p><button class="community-retry" type="button" data-action="back-to-chat-list">Вернуться к списку</button></section>';
      }
    })();
  }

  async function pollChatMessages(chatVersion) {
    if (chatPollBusy || chatVersion !== chatPageVersion || !chatActiveId) return;
    chatPollBusy = true;
    try {
      const latest = chatMessages[chatMessages.length - 1]?.messageId;
      const result = await fetchChatMessages(chatActiveId, { after: latest, limit: 100 });
      if (!result || chatVersion !== chatPageVersion || chatActiveId !== result.chatId) return;
      if (!result.messages.length) return;
      const list = document.getElementById("chat-message-list");
      const timeline = document.getElementById("chat-timeline");
      if (!list || !timeline) return;
      const nearBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 120;
      const known = new Set(chatMessages.map(item => item.messageId));
      const fresh = result.messages.filter(item => !known.has(item.messageId));
      if (!fresh.length) return;
      chatMessages.push(...fresh);
      if (list) {
        list.insertAdjacentHTML("beforeend", fresh.map(renderChatMessage).join(""));
      } else {
        const empty = timeline.querySelector(".chat-empty-history");
        if (empty) empty.remove();
        timeline.insertAdjacentHTML("beforeend",
          '<div class="chat-message-list" id="chat-message-list">' + fresh.map(renderChatMessage).join("") + "</div>");
      }
      if (nearBottom) timeline.scrollTop = timeline.scrollHeight;
    } catch (error) {
      const feedback = document.getElementById("chat-composer-feedback");
      if (feedback) feedback.textContent = "Нет связи с историей чата. Повторяем автоматически…";
    } finally {
      chatPollBusy = false;
    }
  }

  async function loadOlderChatMessages() {
    if (!chatActiveId || !chatMessages.length || !chatHasMore) return;
    const button = pageContent.querySelector('[data-action="chat-load-older"]');
    if (button) { button.disabled = true; button.textContent = "Загружаем…"; }
    try {
      const before = chatMessages[0].messageId;
      const result = await fetchChatMessages(chatActiveId, { before, limit: 60 });
      if (!result) return;
      const fresh = result.messages.filter(item => !chatMessages.some(old => old.messageId === item.messageId));
      chatMessages.unshift(...fresh);
      chatHasMore = result.hasMore;
      const timeline = document.getElementById("chat-timeline");
      const oldHeight = timeline?.scrollHeight || 0;
      const olderMarkup = chatHasMore ? '<button class="chat-load-older" type="button" data-action="chat-load-older">Загрузить предыдущие сообщения</button>' : "";
      const list = document.getElementById("chat-message-list");
      if (list) list.insertAdjacentHTML("afterbegin", fresh.map(renderChatMessage).join(""));
      if (!chatHasMore) pageContent.querySelector(".chat-load-older")?.remove();
      else if (!pageContent.querySelector(".chat-load-older") && timeline) {
        timeline.insertAdjacentHTML("afterbegin", olderMarkup);
      } else {
        const currentButton = pageContent.querySelector(".chat-load-older");
        if (currentButton) {
          currentButton.disabled = false;
          currentButton.textContent = "Загрузить предыдущие сообщения";
        }
      }
      if (timeline) timeline.scrollTop += timeline.scrollHeight - oldHeight;
    } catch (error) {
      if (button) { button.disabled = false; button.textContent = error.message || "Повторить"; }
    }
  }

  function setChatReplyTarget(messageId, author, text) {
    chatReplyTarget = { messageId: String(messageId), author: String(author || "Участник"), text: String(text || "") };
    const banner = document.getElementById("chat-reply-banner");
    if (!banner) return;
    document.getElementById("chat-reply-name").textContent = "Ответ: " + chatReplyTarget.author;
    document.getElementById("chat-reply-text").textContent = chatReplyTarget.text.slice(0, 180) || "Вложение";
    banner.classList.remove("is-hidden");
    document.querySelector('#creator-chat-form textarea[name="text"]')?.focus();
  }

  async function setChatMessageReaction(messageId, emoji) {
    const id = String(messageId || "");
    if (!id || chatReactionPending.has(id)) return;
    const article = document.getElementById("chat-message-" + id);
    if (!article) return;
    chatReactionPending.add(id);
    article.querySelectorAll(".chat-reaction-controls button").forEach(button => { button.disabled = true; });
    const feedback = document.getElementById("chat-composer-feedback");
    try {
      const response = await fetch("/api/control/chat", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: chatActiveId, messageId: id, emoji }),
      });
      const result = await readResponse(response);
      if (response.status === 401) {
        showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
        return;
      }
      if (!response.ok || result.data.ok !== true) {
        const errors = {
          message_not_found: "Сообщение больше не найдено в сохранённой истории.",
          reaction_not_available: "Эта реакция не разрешена в настройках выбранного Telegram-чата.",
          message_cannot_be_reacted: "Telegram не разрешает ставить реакцию на это сообщение.",
          reaction_delivery_uncertain: "Telegram не подтвердил результат. Обнови чат перед повторной попыткой.",
          reaction_persistence_unavailable: "Telegram мог принять реакцию, но не удалось обновить локальную историю.",
        };
        throw new Error(errors[result.data.error] || "Не удалось изменить реакцию.");
      }
      const message = chatMessages.find(item => item.messageId === id);
      if (message) {
        message.botReaction = result.data.reaction || null;
        const currentArticle = document.getElementById("chat-message-" + id);
        if (currentArticle) currentArticle.outerHTML = renderChatMessage(message);
      }
      if (feedback) feedback.textContent = emoji
        ? "MIB поставил реакцию " + emoji + "."
        : "Реакция MIB снята.";
    } catch (error) {
      if (feedback) feedback.textContent = error.message || "Не удалось изменить реакцию.";
      const currentArticle = document.getElementById("chat-message-" + id);
      currentArticle?.querySelectorAll(".chat-reaction-controls button").forEach(button => { button.disabled = false; });
    } finally {
      chatReactionPending.delete(id);
    }
  }

  async function sendCreatorChatMessage(form) {
    const chatId = form.dataset.chatId || "";
    const textarea = form.querySelector('textarea[name="text"]');
    const fileInput = document.getElementById("chat-file-input");
    const feedback = document.getElementById("chat-composer-feedback");
    const button = form.querySelector('button[type="submit"]');
    const text = textarea?.value.trim() || "";
    const file = fileInput?.files?.[0] || null;
    if (!text && !file) {
      if (feedback) feedback.textContent = "Напиши сообщение или прикрепи файл.";
      return;
    }
    if (!window.crypto?.randomUUID) {
      if (feedback) feedback.textContent = "Не удалось создать ID отправки. Обнови страницу.";
      return;
    }
    const replyToMessageId = chatReplyTarget?.messageId || "";
    const fingerprint = JSON.stringify({
      text,
      fileName: file?.name || "",
      fileSize: file?.size || 0,
      fileModified: file?.lastModified || 0,
      replyToMessageId,
    });
    const storageKey = "mib-control-chat-request:" + chatId;
    let storedAttempt = null;
    try { storedAttempt = JSON.parse(window.sessionStorage.getItem(storageKey) || "null"); } catch {}
    const requestId = storedAttempt?.fingerprint === fingerprint && storedAttempt?.requestId
      ? storedAttempt.requestId
      : window.crypto.randomUUID();
    try { window.sessionStorage.setItem(storageKey, JSON.stringify({ requestId, fingerprint })); } catch {}
    button.disabled = true;
    if (feedback) feedback.textContent = file ? "Передаём вложение в Telegram…" : "Отправляем сообщение в Telegram…";
    try {
      if (file) {
        const body = new FormData();
        body.set("chatId", chatId);
        body.set("requestId", requestId);
        body.set("caption", text);
        if (replyToMessageId) body.set("replyToMessageId", replyToMessageId);
        body.set("file", file, file.name);
        const response = await fetch("/api/control/chat", {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          body,
        });
        const result = await readResponse(response);
        if (response.status === 401) {
          showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
          return;
        }
        if (!response.ok || result.data.ok !== true) {
          const errors = {
            file_too_large: "Файл больше разрешённого лимита 3,8 МБ.",
            community_busy: "MIB уже отправляет другое сообщение в этот чат.",
            delivery_uncertain: "Результат отправки не подтверждён. Проверь Telegram, прежде чем повторять.",
            telegram_rejected: "Telegram отклонил это вложение.",
          };
          const error = new Error(errors[result.data.error] || "Не удалось отправить вложение.");
          error.code = result.data.error || "media_send_failed";
          throw error;
        }
        fileInput.value = "";
        const selected = document.getElementById("chat-file-selected");
        if (selected) selected.textContent = "";
      } else {
        await postCommunityAction({
          action: "send_message",
          chatId,
          requestId,
          text,
          replyToMessageId: replyToMessageId || null,
        });
      }
      try { window.sessionStorage.removeItem(storageKey); } catch {}
      if (textarea) textarea.value = "";
      chatReplyTarget = null;
      document.getElementById("chat-reply-banner")?.classList.add("is-hidden");
      if (feedback) feedback.textContent = "Отправлено от имени MIB. 🖤";
      await pollChatMessages(chatPageVersion);
      const timeline = document.getElementById("chat-timeline");
      if (timeline) timeline.scrollTop = timeline.scrollHeight;
    } catch (error) {
      if (error.code === "telegram_rejected" || error.code === "previous_attempt_failed") {
        try { window.sessionStorage.removeItem(storageKey); } catch {}
      }
      if (feedback) feedback.textContent = error.message || "Ошибка отправки.";
    } finally {
      button.disabled = false;
    }
  }

  function openChatById(chatId) {
    const group = communityCache.find(item => item.chatId === chatId);
    if (!group) return;
    document.getElementById("page-kicker").textContent = "CONTROL / CHAT";
    document.getElementById("breadcrumb-current").textContent = "ЧАТ";
    document.querySelectorAll(".nav-item[data-section]").forEach(button => {
      const active = button.dataset.section === "chat";
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    stopChatPolling();
    renderChatConversation(chatId, group);
  }

  async function renderChatPage(version) {
    stopChatPolling();
    pageContent.innerHTML = '<section class="community-loading"><span class="entry-loader"><span></span></span><p>Загружаем доступные чаты…</p></section>';
    try {
      const communities = await loadCommunities();
      if (version !== renderVersion || communities === null) return;
      communityCache = communities;
      pageContent.innerHTML = renderChatList(communities);
    } catch (error) {
      if (version !== renderVersion) return;
      pageContent.innerHTML = '<section class="community-empty"><div class="placeholder-mark">!</div><h2>Не удалось получить чаты</h2><p>' +
        escapeHtml(error.message) + '</p><button class="community-retry" type="button" data-action="retry-chat-list">Повторить</button></section>';
    }
  }

  async function renderPage(name) {
    const page = pages[name] || pages.overview;
    const version = ++renderVersion;
    if (name !== "chat") {
      chatPageVersion += 1;
      stopChatPolling();
    }
    document.getElementById("page-kicker").textContent = page.kicker;
    document.getElementById("breadcrumb-current").textContent = page.breadcrumb;
    document.getElementById("page-title").textContent = page.title;
    document.getElementById("page-description").textContent = page.description;

    document.querySelectorAll(".nav-item[data-section]").forEach(button => {
      const active = button.dataset.section === name;
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });

    if (name === "overview") {
      pageContent.innerHTML = overviewMarkup;
      return;
    }

    if (name === "chat") {
      await renderChatPage(version);
      return;
    }

    if (name === "communities") {
      pageContent.innerHTML = '<section class="community-loading"><span class="entry-loader"><span></span></span><p>Загружаем разрешённые сообщества…</p></section>';
      try {
        const communities = await loadCommunities();
        if (version !== renderVersion || communities === null) return;
        communityCache = communities;
        pageContent.innerHTML = renderCommunityList(communities);
      } catch (error) {
        if (version !== renderVersion) return;
        pageContent.innerHTML =
          '<section class="community-empty"><div class="placeholder-mark">!</div>' +
          '<h2>Не удалось получить данные</h2><p>' + escapeHtml(error.message) + '</p>' +
          '<button class="community-retry" type="button" data-action="retry-communities">Повторить</button></section>';
      }
      return;
    }

    if (name === "commandReplies") {
      pageContent.innerHTML = '<section class="community-loading"><span class="entry-loader"><span></span></span><p>Загружаем реплики MIB…</p></section>';
      try {
        const replies = await loadCommandReplies();
        if (version !== renderVersion || replies === null) return;
        pageContent.innerHTML = renderCommandReplyCards(replies);
      } catch (error) {
        if (version !== renderVersion) return;
        pageContent.innerHTML = '<section class="community-empty"><div class="placeholder-mark">!</div><h2>Не удалось загрузить реплики</h2><p>' + escapeHtml(error.message) + '</p><button class="community-retry" type="button" data-action="retry-command-replies">Повторить</button></section>';
      }
      return;
    }

    if (name === "security") {
      pageContent.innerHTML = '<section class="community-loading"><span class="entry-loader"><span></span></span><p>Проверяем сессии и компоненты MIB…</p></section>';
      try {
        const snapshot = await loadSecurity();
        if (version !== renderVersion || snapshot === null) return;
        pageContent.innerHTML = renderSecurity(snapshot);
      } catch (error) {
        if (version !== renderVersion) return;
        pageContent.innerHTML = '<section class="community-empty"><div class="placeholder-mark">!</div><h2>Не удалось загрузить безопасность</h2><p>' + escapeHtml(error.message) + '</p><button class="community-retry" type="button" data-action="retry-security">Повторить</button></section>';
      }
      return;
    }

    if (name === "delivery") {
      pageContent.innerHTML = '<section class="community-loading"><span class="entry-loader"><span></span></span><p>Сверяем очереди и состояние доставки…</p></section>';
      try {
        const snapshot = await loadOperations();
        if (version !== renderVersion || snapshot === null) return;
        pageContent.innerHTML = renderOperations(snapshot);
      } catch (error) {
        if (version !== renderVersion) return;
        pageContent.innerHTML =
          '<section class="community-empty"><div class="placeholder-mark">!</div>' +
          '<h2>Не удалось получить состояние операций</h2><p>' + escapeHtml(error.message) + '</p>' +
          '<button class="community-retry" type="button" data-action="refresh-operations">Повторить</button></section>';
      }
      return;
    }

    if (name === "people" || name === "memory") {
      await renderPeopleWorkspace(name, version);
      return;
    }

    pageContent.innerHTML =
      '<section class="placeholder-panel">' +
        '<div class="placeholder-mark" aria-hidden="true">' + page.symbol + '</div>' +
        '<div class="section-kicker">MODULE / PLANNED</div>' +
        '<h2>' + page.heading + '</h2>' +
        '<p>' + page.text + '</p>' +
        '<span class="placeholder-tag">СЛЕДУЮЩИЙ ЭТАП РАЗРАБОТКИ</span>' +
      '</section>';
  }

  function attachNavigation() {
    document.addEventListener("click", event => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const actionButton = target.closest("[data-action]");
      const action = actionButton?.dataset.action;
      if (action === "back-to-chat-list" || action === "retry-chat-list") {
        chatPageVersion += 1;
        void renderPage("chat");
        return;
      }
      if (action === "chat-load-older") { void loadOlderChatMessages(); return; }
      if (action === "chat-clear-reply") {
        chatReplyTarget = null;
        document.getElementById("chat-reply-banner")?.classList.add("is-hidden");
        return;
      }
      if (action === "chat-attach") {
        document.getElementById("chat-file-input")?.click();
        return;
      }
      if (action === "toggle-reply-command") {
        const item = actionButton.closest("[data-reply-command-item]");
        if (!item) return;
        const wasOpen = item.classList.contains("is-open");
        pageContent.querySelectorAll(".reply-command-item.is-open").forEach(openItem => {
          openItem.classList.remove("is-open");
          const openButton = openItem.querySelector("[data-action='toggle-reply-command']");
          const openPanel = openButton?.dataset.panelId ? document.getElementById(openButton.dataset.panelId) : null;
          if (openButton) openButton.setAttribute("aria-expanded", "false");
          if (openPanel) openPanel.hidden = true;
        });
        if (!wasOpen) {
          item.classList.add("is-open");
          actionButton.setAttribute("aria-expanded", "true");
          const panel = actionButton.dataset.panelId ? document.getElementById(actionButton.dataset.panelId) : null;
          if (panel) panel.hidden = false;
        }
        return;
      }
      if (action === "edit-profile-fact") {
        openProfileFactEditor(actionButton, "edit_fact");
        return;
      }
      if (action === "remove-profile-fact") {
        openProfileFactEditor(actionButton, "remove_fact");
        return;
      }
      if (action === "cancel-profile-edit") {
        actionButton.closest(".profile-edit-form")?.remove();
        return;
      }
      if (action === "retry-security") { void renderPage("security"); return; }
      if (action === "revoke-control-session") {
        const sessionId = actionButton?.dataset.sessionId || "";
        if (sessionId && window.confirm("Завершить этот сеанс?")) {
          void performSecurityAction(actionButton, { action: "revoke_session", sessionId }, "Сеанс завершён.");
        }
        return;
      }
      if (action === "revoke-other-control-sessions") {
        if (window.confirm("Завершить все остальные сеансы Творца? Текущий браузер останется подключён.")) {
          void performSecurityAction(actionButton, { action: "revoke_others" }, "Остальные сеансы завершены.");
        }
        return;
      }
      if (action === "save-global-setting") { void saveGlobalSetting(actionButton); return; }
      if (action === "preview-command-reply") { void performCommandReplyAction(actionButton, "preview"); return; }
      if (action === "save-command-reply") { void performCommandReplyAction(actionButton, "save"); return; }
      if (action === "retry-command-replies") { void renderPage("commandReplies"); return; }
      if (action === "toggle-pause") {
        void toggleCommunityPause(actionButton);
        return;
      }
      if (action === "toggle-slash-commands") {
        void toggleCommunitySlashCommands(actionButton);
        return;
      }
      if (action === "reset-message-attempt") {
        resetManualMessageAttempt(document.getElementById("manual-message-form"));
        return;
      }
      if (action === "back-to-communities" || action === "retry-communities") {
        void renderPage("communities");
        return;
      }

      if (action === "refresh-operations") {
        void renderPage("delivery");
        return;
      }
      if (action === "load-more-operations") {
        void loadMoreOperationEvents(actionButton);
        return;
      }
      if (action === "retry-blocked-delivery") {
        void performBlockedDeliveryAction(actionButton, "retry_blocked_delivery");
        return;
      }
      if (action === "cancel-blocked-delivery") {
        void performBlockedDeliveryAction(actionButton, "cancel_blocked_delivery");
        return;
      }

      if (action === "retry-people") {
        void renderPeopleWorkspace(peopleActiveSection, ++renderVersion, peopleChatId, peopleQuery);
        return;
      }
      if (action === "back-to-people") {
        void renderPeopleWorkspace(peopleActiveSection, ++renderVersion, peopleChatId, peopleQuery);
        return;
      }

      const personCard = target.closest("[data-person-id]");
      if (personCard) {
        const userId = personCard.dataset.personId || "";
        const chatId = peopleChatId;
        void openPersonMemory(chatId, userId);
        return;
      }

      const reactionOption = target.closest("[data-chat-reaction-emoji]");
      if (reactionOption) {
        void setChatMessageReaction(
          reactionOption.dataset.chatReactionMessageId,
          reactionOption.dataset.chatReactionEmoji,
        );
        return;
      }
      const reactionClear = target.closest("[data-chat-reaction-clear-id]");
      if (reactionClear) {
        void setChatMessageReaction(reactionClear.dataset.chatReactionClearId, null);
        return;
      }
      const reactionToggle = target.closest("[data-chat-reaction-toggle-id]");
      if (reactionToggle) {
        const messageId = reactionToggle.dataset.chatReactionToggleId || "";
        const article = document.getElementById("chat-message-" + messageId);
        const picker = article?.querySelector("[data-chat-reaction-picker-id]");
        if (picker) {
          const open = picker.classList.toggle("is-hidden") === false;
          reactionToggle.setAttribute("aria-expanded", String(open));
        }
        return;
      }

      const chatCard = target.closest("[data-chat-open]");
      if (chatCard) {
        openChatById(chatCard.dataset.chatOpen || "");
        return;
      }
      const replyButton = target.closest("[data-chat-reply-id]");
      if (replyButton) {
        setChatReplyTarget(
          replyButton.dataset.chatReplyId,
          replyButton.dataset.chatReplyAuthor,
          replyButton.dataset.chatReplyText,
        );
        return;
      }
      const groupCard = target.closest("[data-community-id]");
      if (groupCard) {
        renderCommunityDetails(groupCard.dataset.communityId || "");
        return;
      }

      const button = target.closest("[data-section]");
      if (!button) return;
      const section = button.dataset.section;
      if (!pages[section]) return;
      void renderPage(section);
      if (window.matchMedia("(max-width:760px)").matches) {
        document.querySelector(".main-content").scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });

    document.addEventListener("input", event => {
      const input = event.target;
      if (input instanceof HTMLInputElement && input.id === "chat-file-input") {
        const selected = document.getElementById("chat-file-selected");
        if (selected) selected.textContent = input.files?.[0]
          ? input.files[0].name + " · " + formatCount(Math.ceil(input.files[0].size / 1024)) + " КБ"
          : "";
        return;
      }
      if (!(input instanceof HTMLInputElement) || !input.matches("[data-reply-search]")) return;
      const query = input.value.trim().toLocaleLowerCase("ru");
      const items = [...pageContent.querySelectorAll("[data-reply-command-item]")];
      let visible = 0;
      items.forEach(item => {
        const matches = !query || (item.dataset.search || "").includes(query);
        item.hidden = !matches;
        if (matches) visible += 1;
        else if (item.classList.contains("is-open")) {
          item.classList.remove("is-open");
          const button = item.querySelector("[data-action='toggle-reply-command']");
          const panel = button?.dataset.panelId ? document.getElementById(button.dataset.panelId) : null;
          if (button) button.setAttribute("aria-expanded", "false");
          if (panel) panel.hidden = true;
        }
      });
      const status = pageContent.querySelector("[data-reply-search-status]");
      if (status) {
        status.textContent = query
          ? (visible ? "Найдено разделов: " + visible + "." : "Ничего не найдено. Попробуй другое название или команду.")
          : "Разделов: " + items.length + ". Выбери команду, чтобы раскрыть её настройки.";
      }
    });

    document.addEventListener("submit", event => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      if (form.dataset.profileEditForm === "true") {
        event.preventDefault();
        void submitProfileEdit(form);
        return;
      }
      if (form.id === "creator-chat-form") {
        event.preventDefault();
        void sendCreatorChatMessage(form);
        return;
      }
      if (form.id === "manual-message-form") {
        event.preventDefault();
        void sendManualMessage(form);
        return;
      }
      if (form.id === "people-filter-form") {
        event.preventDefault();
        void submitPeopleFilter(form);
      }
    });
  }

  async function authenticate() {
    const response = await requestSession("GET");
    const result = await readResponse(response);
    if (response.status === 401) return null;
    if (!response.ok || result.data.ok !== true) {
      throw new Error("Не удалось проверить защищённую сессию. Обнови страницу немного позже.");
    }
    return result.data;
  }

  async function refreshSession() {
    refreshButton.classList.add("is-loading");
    refreshButton.disabled = true;
    try {
      const session = await authenticate();
      if (!session) {
        showLogin("Сеанс завершён", "Войди через Telegram, чтобы снова открыть личный пульт.");
        return;
      }
      updateTimestamp();
    } catch (error) {
      sessionState.textContent = "СЕАНС НЕ ПРОВЕРЕН";
      showLogin("Не удалось проверить доступ", error.message || "Попробуй войти заново.");
    } finally {
      refreshButton.classList.remove("is-loading");
      refreshButton.disabled = false;
    }
  }

  async function logout() {
    logoutButton.disabled = true;
    try {
      const response = await requestSession("DELETE");
      if (response.status === 401) {
        showLogin("Сеанс завершён", "Для продолжения подтверди личность через Telegram.");
        return;
      }
      if (!response.ok && response.status !== 204) {
        throw new Error("Сервер не подтвердил отзыв сеанса. Попробуй ещё раз.");
      }
      showLogin("Сеанс завершён", "Для продолжения подтверди личность через Telegram.");
    } catch (error) {
      sessionState.textContent = "ВЫХОД НЕ ПОДТВЕРЖДЁН";
      const notice = document.createElement("p");
      notice.className = "security-action-result";
      notice.textContent = error.message || "Не удалось завершить сеанс.";
      pageContent.prepend(notice);
    } finally {
      logoutButton.disabled = false;
    }
  }

  async function boot() {
    try {
      const session = await authenticate();
      if (!session) {
        showLogin("Личный контур MIB", "Войди через Telegram. Сервер откроет доступ только подтверждённой учётной записи Творца.");
        return;
      }
      showApp();
      updateTimestamp();
      attachNavigation();
      renderPage("overview");
    } catch (error) {
      showLogin("Пульт пока закрыт", error.message || "Не удалось подтвердить доступ.");
    }
  }

  refreshButton.addEventListener("click", refreshSession);
  logoutButton.addEventListener("click", logout);
  boot();
})();
