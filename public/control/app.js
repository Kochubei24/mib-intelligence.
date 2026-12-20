(() => {
  const telegram = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  const entry = document.getElementById("entry");
  const entryTitle = document.getElementById("entry-title");
  const entryMessage = document.getElementById("entry-message");
  const app = document.getElementById("app");
  const refreshButton = document.getElementById("refresh-button");
  const sessionState = document.getElementById("session-state");
  const pageContent = document.getElementById("page-content");
  const overviewMarkup = pageContent.innerHTML;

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
      text: "Здесь появится список подключённых групп, их статус, настройки доступа и инструменты управления. Сначала подключим реальные данные, затем добавим действия.",
    },
    people: {
      kicker: "CONTROL / PEOPLE",
      breadcrumb: "ПОЛЬЗОВАТЕЛИ",
      title: "Пользователи",
      description: "Участники сообществ и управление их доступом.",
      symbol: "◎",
      heading: "Пользователи и доступ",
      text: "Здесь будут поиск участников, сведения об их доступе и инструменты управления ограничениями. Пока интерфейс не выполняет никаких изменений в данных.",
    },
    memory: {
      kicker: "CONTROL / PERSONALITY MEMORY",
      breadcrumb: "ПАМЯТЬ О ЛИЧНОСТЯХ",
      title: "Память о личностях",
      description: "Профили людей, основанные на сообщениях и наблюдаемом поведении.",
      symbol: "⌁",
      heading: "Профили и контекст",
      text: "В этом разделе разместим поиск по людям, просмотр профилей, историю изменений и аккуратное разделение собственных слов человека и мнений окружающих.",
    },
    delivery: {
      kicker: "CONTROL / OPERATIONS",
      breadcrumb: "ДОСТАВКА",
      title: "Операции",
      description: "Состояние обработки запросов и доставки ответов MIB.",
      symbol: "⇢",
      heading: "Очередь и доставка",
      text: "Здесь появится понятный обзор текущих операций, ожидающих доставок и задач, требующих внимания. На этом этапе панель работает в режиме чтения и не вмешивается в очередь бота.",
    },
    security: {
      kicker: "CONTROL / SECURITY",
      breadcrumb: "БЕЗОПАСНОСТЬ",
      title: "Безопасность",
      description: "Защита доступа к панели и контроль важных событий.",
      symbol: "⌑",
      heading: "Защищённый контур",
      text: "Здесь разместим настройки доступа и журнал важных событий. Проверка личности уже выполняется сервером; браузер не может самостоятельно назначить себе права Творца.",
    },
  };

  function setEntry(title, message) {
    app.classList.add("is-hidden");
    app.setAttribute("aria-hidden", "true");
    entry.classList.remove("is-hidden");
    entryTitle.textContent = title;
    entryMessage.textContent = message;
  }

  function showApp() {
    entry.classList.add("is-hidden");
    app.classList.remove("is-hidden");
    app.setAttribute("aria-hidden", "false");
  }

  async function requestSession(method, initData) {
    const options = {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    };
    if (method === "POST") {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify({ initData });
    }
    return fetch("/api/control/session", options);
  }

  async function readResponse(response) {
    let data = {};
    try {
      data = await response.json();
    } catch {
      data = {};
    }
    return { response, data };
  }

  function updateTimestamp() {
    const now = new Date();
    const time = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Kyiv",
      hour: "2-digit",
      minute: "2-digit",
    }).format(now);
    const date = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Kyiv",
      day: "2-digit",
      month: "short",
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
      if (window.matchMedia("(max-width: 760px)").matches) {
        document.querySelector(".main-content").scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  }

  async function authenticate() {
    setEntry("Открываем защищённый контур", "Проверяем доступ Творца через Telegram.");

    const existing = await requestSession("GET");
    if (existing.ok) {
      const result = await readResponse(existing);
      return result.data;
    }
    if (existing.status !== 401) {
      throw new Error("Не удалось проверить защищённую сессию. Попробуйте обновить пульт.");
    }

    const initData = telegram && typeof telegram.initData === "string" ? telegram.initData : "";
    if (!initData) {
      throw new Error("Откройте пульт через меню бота MIB в личном чате Telegram.");
    }

    const created = await requestSession("POST", initData);
    const result = await readResponse(created);
    if (!created.ok || result.data.ok !== true) {
      throw new Error("Telegram не подтвердил доступ. Закройте пульт и откройте его заново из личного чата MIB.");
    }
    return result.data;
  }

  async function refreshSession() {
    refreshButton.classList.add("is-loading");
    refreshButton.disabled = true;
    try {
      const response = await requestSession("GET");
      const result = await readResponse(response);
      if (!response.ok || result.data.ok !== true) {
        throw new Error("Сеанс завершён. Откройте пульт заново из личного чата MIB.");
      }
      updateTimestamp();
      sessionState.innerHTML = '<span class="live-dot"></span>СЕАНС АКТИВЕН';
    } catch (error) {
      sessionState.textContent = "СЕАНС НЕ ПРОВЕРЕН";
      setEntry("Требуется повторный вход", error.message || "Не удалось проверить доступ.");
    } finally {
      refreshButton.classList.remove("is-loading");
      refreshButton.disabled = false;
    }
  }

  async function boot() {
    try {
      const session = await authenticate();
      if (!session || session.ok !== true) throw new Error("Доступ не подтверждён.");
      showApp();
      updateTimestamp();
      attachNavigation();
      renderPage("overview");
    } catch (error) {
      setEntry("Пульт пока закрыт", error.message || "Не удалось подтвердить доступ.");
    }
  }

  if (telegram) {
    try {
      telegram.ready();
      telegram.expand();
      if (typeof telegram.setHeaderColor === "function") telegram.setHeaderColor("#090e13");
      if (typeof telegram.setBackgroundColor === "function") telegram.setBackgroundColor("#090e13");
    } catch {
      // The interface remains usable when an older Telegram client lacks an optional method.
    }
  }

  refreshButton.addEventListener("click", refreshSession);
  boot();
})();
