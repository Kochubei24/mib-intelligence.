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

  const style = document.createElement("style");
  style.textContent = `
    .control-login-button {
      min-height: 46px; margin-top: 25px; padding: 0 22px; display: inline-flex;
      align-items: center; justify-content: center; border: 1px solid rgba(112,226,220,.38);
      border-radius: 12px; color: #071b1c; background: linear-gradient(135deg,#9af0dc,#58c7c2);
      box-shadow: 0 10px 30px rgba(55,190,183,.14); font-size: 13px; font-weight: 750;
      text-decoration: none; transition: transform .18s ease, box-shadow .18s ease;
    }
    .control-login-button:hover { transform: translateY(-1px); box-shadow: 0 13px 34px rgba(55,190,183,.22); }
    .control-logout-button {
      min-height: 34px; padding: 0 12px; border: 1px solid rgba(172,199,218,.17);
      border-radius: 10px; color: #9eafb9; background: rgba(255,255,255,.025);
      font: inherit; font-size: 10px; cursor: pointer;
    }
    .control-logout-button:hover { border-color: rgba(228,189,121,.34); color: #e9c995; }
    .control-logout-button:disabled { opacity: .55; cursor: wait; }
    @media(max-width:760px) { .control-logout-button { min-height:31px; padding:0 9px; font-size:9px; } }
  `;
  document.head.appendChild(style);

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
      description: "Пространства, в которых работает MIB, и правила доступа к ним.",
      symbol: "◈",
      heading: "Управление сообществами",
      text: "Здесь появится список подключённых групп, их статус, настройки доступа и инструменты управления.",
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

  function renderPage(name) {
    const page = pages[name] || pages.overview;
    document.getElementById("page-kicker").textContent = page.kicker;
    document.getElementById("breadcrumb-current").textContent = page.breadcrumb;
    document.getElementById("page-title").textContent = page.title;
    document.getElementById("page-description").textContent = page.description;

    if (name === "overview") {
      pageContent.innerHTML = overviewMarkup;
    } else {
      pageContent.innerHTML =
        '<section class="placeholder-panel">' +
          '<div class="placeholder-mark" aria-hidden="true">' + page.symbol + '</div>' +
          '<div class="section-kicker">MODULE / PLANNED</div>' +
          '<h2>' + page.heading + '</h2>' +
          '<p>' + page.text + '</p>' +
          '<span class="placeholder-tag">СЛЕДУЮЩИЙ ЭТАП РАЗРАБОТКИ</span>' +
        '</section>';
    }

    document.querySelectorAll(".nav-item[data-section]").forEach(button => {
      const active = button.dataset.section === name;
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
  }

  function attachNavigation() {
    document.addEventListener("click", event => {
      const button = event.target.closest("[data-section]");
      if (!button) return;
      const section = button.dataset.section;
      if (!pages[section]) return;
      renderPage(section);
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
