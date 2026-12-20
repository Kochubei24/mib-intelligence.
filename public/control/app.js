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

  const pages = {
    overview: {
      kicker: "CONTROL / OVERVIEW",
      breadcrumb: "ОБЗОР",
      title: "С возвращением, Творец.",
      description: "Всё управление MIB — в одном месте. Начинаем с прочной основы.",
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
      description: "Участники сообществ и управление их доступом.",
      symbol: "◎",
      heading: "Пользователи и доступ",
      text: "Поиск участников, сведения об их доступе, исключения и управление ограничениями.",
    },
    memory: {
      kicker: "CONTROL / PERSONALITY MEMORY",
      breadcrumb: "ПАМЯТЬ О ЛИЧНОСТЯХ",
      title: "Память о личностях",
      description: "Профили людей, основанные на сообщениях и наблюдаемом поведении.",
      symbol: "⌁",
      heading: "Профили и контекст",
      text: "Поиск по людям, просмотр профилей, источники наблюдений и история изменений оценок.",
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
      return '<button class="community-card" type="button" data-community-id="' + escapeHtml(group.chatId) + '">' +
        '<div class="community-card-top"><span class="community-type">' + type + '</span>' +
        '<span class="community-access"><i></i>ДОСТУП РАЗРЕШЁН</span></div>' +
        '<h2>' + escapeHtml(group.title) + '</h2>' +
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
    document.getElementById("page-description").textContent = "Обзор выбранной группы и состояние накопленной MIB истории.";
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
        '<div class="section-kicker">NEXT OPERATIONS</div>' +
        '<h3>Инструменты управления сообществом</h3>' +
        '<p>Следующими подключим импорт исторических сообщений и начальный анализ участников, режим паузы ответов и ручную отправку сообщения от лица MIB.</p>' +
        '<span class="community-meta">ДОСТУП РАЗРЕШЁН С ' + escapeHtml(formatCommunityDate(group.authorizedAt)) + '</span>' +
      '</section>';

    document.querySelectorAll(".nav-item[data-section]").forEach(button => {
      const active = button.dataset.section === "communities";
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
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

  async function renderPage(name) {
    const page = pages[name] || pages.overview;
    const version = ++renderVersion;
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

      const groupCard = target.closest("[data-community-id]");
      if (groupCard) {
        renderCommunityDetails(groupCard.dataset.communityId || "");
        return;
      }

      const action = target.closest("[data-action]")?.dataset.action;
      if (action === "back-to-communities" || action === "retry-communities") {
        void renderPage("communities");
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
    try { await requestSession("DELETE"); }
    finally {
      logoutButton.disabled = false;
      showLogin("Сеанс завершён", "Для продолжения подтверди личность через Telegram.");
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
