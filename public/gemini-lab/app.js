(() => {
  const state = {
    messages: [],
    ready: false,
    loading: false,
    typingNode: null,
  };

  const elements = {
    status: document.getElementById("connection-status"),
    access: document.getElementById("access-panel"),
    accessTitle: document.getElementById("access-title"),
    accessMessage: document.getElementById("access-message"),
    thread: document.getElementById("thread"),
    welcome: document.getElementById("welcome-message"),
    notice: document.getElementById("notice"),
    form: document.getElementById("composer"),
    question: document.getElementById("question"),
    send: document.getElementById("send-button"),
    clear: document.getElementById("clear-chat"),
  };

  function updateControls() {
    elements.question.disabled = !state.ready || state.loading;
    elements.send.disabled = !state.ready || state.loading;
    elements.clear.disabled = !state.ready || state.loading || state.messages.length === 0;
  }

  function setReady(ready) {
    state.ready = ready;
    updateControls();
  }

  function showNotice(message) {
    elements.notice.textContent = String(message || "");
    elements.notice.hidden = !message;
  }

  function showAccess(title, message) {
    state.ready = false;
    setReady(false);
    elements.accessTitle.textContent = title;
    elements.accessMessage.textContent = message;
    elements.access.hidden = false;
    elements.thread.hidden = true;
    elements.form.hidden = true;
    elements.status.textContent = "Доступ не подтверждён";
  }

  async function checkSession() {
    try {
      const response = await fetch("/api/control/session", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 401) {
        showAccess("Нужна сессия Creator", "Сначала войди в MIB Control Center через Telegram. После входа вернись сюда — лаборатория использует ту же сессию.");
        return;
      }
      if (!response.ok || !result.ok) {
        showAccess("Лаборатория пока недоступна", "Не удалось проверить сессию или соединение с базой. Проверь Preview и повтори попытку.");
        return;
      }
      elements.access.hidden = true;
      elements.thread.hidden = false;
      elements.form.hidden = false;
      elements.status.textContent = "Сессия Creator подтверждена · диалог изолирован";
      setReady(true);
    } catch {
      showAccess("Не удалось проверить доступ", "Проверь соединение и обнови страницу.");
    }
  }

  function createMessage(role, content, meta = "") {
    const article = document.createElement("article");
    article.className = "message " + role;

    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = role === "user" ? "Т" : "M";

    const wrap = document.createElement("div");
    wrap.className = "bubble-wrap";

    const label = document.createElement("div");
    label.className = "message-label";
    label.textContent = role === "user" ? "ТВОРЕЦ" : "MIB";

    const bubble = document.createElement("div");
    bubble.className = "bubble " + (role === "user" ? "user-bubble" : "assistant-bubble");
    bubble.textContent = content;

    wrap.append(label, bubble);
    if (meta) {
      const metadata = document.createElement("div");
      metadata.className = "message-meta";
      metadata.textContent = meta;
      wrap.append(metadata);
    }
    article.append(avatar, wrap);
    return article;
  }

  function renderMessages() {
    elements.thread.replaceChildren();
    if (!state.messages.length) {
      elements.thread.append(elements.welcome);
      return;
    }
    for (const message of state.messages) {
      elements.thread.append(createMessage(message.role, message.content, message.meta || ""));
    }
    elements.thread.scrollTop = elements.thread.scrollHeight;
    elements.clear.disabled = !state.ready || state.loading || state.messages.length === 0;
  }

  function showTyping() {
    const article = document.createElement("article");
    article.className = "message assistant typing";
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = "M";
    const wrap = document.createElement("div");
    wrap.className = "bubble-wrap";
    const label = document.createElement("div");
    label.className = "message-label";
    label.textContent = "MIB";
    const bubble = document.createElement("div");
    bubble.className = "bubble assistant-bubble";
    bubble.textContent = "Думаю";
    const dots = document.createElement("span");
    dots.className = "typing-dots";
    for (let i = 0; i < 3; i++) dots.append(document.createElement("i"));
    bubble.append(dots);
    wrap.append(label, bubble);
    article.append(avatar, wrap);
    elements.thread.append(article);
    state.typingNode = article;
    elements.thread.scrollTop = elements.thread.scrollHeight;
  }

  function getRequestContext() {
    const context = state.messages.slice(-16).map(({ role, content }) => ({ role, content }));
    while (context.length && context[0].role !== "user") context.shift();
    return context;
  }

  async function sendMessage(text) {
    if (!state.ready || state.loading || !text.trim()) return;
    state.messages.push({ role: "user", content: text.trim() });
    state.loading = true;
    showNotice("");
    renderMessages();
    showTyping();
    updateControls();
    elements.question.value = "";
    elements.question.style.height = "auto";

    try {
      const response = await fetch("/api/control/gemini-lab", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: getRequestContext() }),
      });
      const result = await response.json().catch(() => ({}));
      if (state.typingNode) state.typingNode.remove();
      state.typingNode = null;

      if (response.status === 401) {
        state.messages.pop();
        renderMessages();
        showAccess("Сессия Creator истекла", "Войди повторно через MIB Control Center, затем вернись в лабораторию.");
        return;
      }
      if (!response.ok || !result.ok || typeof result.answer !== "string") {
        state.messages.pop();
        renderMessages();
        showNotice(result.error || "Не удалось получить ответ Gemini.");
        return;
      }

      const metadata = [
        "Gemini · High",
        Number.isFinite(result.durationMs) ? (result.durationMs / 1000).toFixed(1) + " сек" : "",
        result.usage?.totalTokens ? result.usage.totalTokens + " токенов" : "",
      ].filter(Boolean).join(" · ");
      state.messages.push({ role: "assistant", content: result.answer, meta: metadata });
      renderMessages();
      elements.status.textContent = "Ответ получен · Gemini · High";
    } catch {
      if (state.typingNode) state.typingNode.remove();
      state.typingNode = null;
      state.messages.pop();
      renderMessages();
      showNotice("Не удалось соединиться с лабораторией. Проверь подключение и попробуй ещё раз.");
    } finally {
      state.loading = false;
      updateControls();
      elements.clear.disabled = !state.ready || state.messages.length === 0;
      elements.question.focus();
    }
  }

  elements.form.addEventListener("submit", event => {
    event.preventDefault();
    const text = elements.question.value;
    if (text.trim()) sendMessage(text);
  });

  elements.question.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      elements.form.requestSubmit();
    }
  });

  elements.question.addEventListener("input", () => {
    elements.question.style.height = "auto";
    elements.question.style.height = Math.min(elements.question.scrollHeight, 180) + "px";
  });

  elements.clear.addEventListener("click", () => {
    if (state.loading) return;
    state.messages = [];
    showNotice("");
    renderMessages();
    elements.status.textContent = "Диалог очищен · Gemini · High";
  });

  checkSession();
})();
