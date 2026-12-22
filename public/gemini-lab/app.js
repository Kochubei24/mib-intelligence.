(() => {
  const state = {
    messages: [],
    ready: false,
    loading: false,
    typingNode: null,
    labInfo: null,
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
      const response = await fetch("/api/agent-lab", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) {
        showAccess("Лаборатория пока недоступна", result.message || "Не удалось проверить доступ к Gemini или read-only базе Arc2. Проверь защищённый Preview.");
        return;
      }
      state.labInfo = result;
      elements.access.hidden = true;
      elements.thread.hidden = false;
      elements.form.hidden = false;
      const count = Number(result.database?.messageCount || 0).toLocaleString("ru-RU");
      elements.status.textContent = "Arc2 · " + count + " сообщений · read-only · Gemini High";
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
    const context = state.messages.slice(-49).map(({ role, content }) => ({ role, content }));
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
      const response = await fetch("/api/agent-lab", {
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
        showAccess("Preview-доступ не подтверждён", "Проверь вход в Vercel и открой Preview-адрес заново.");
        return;
      }
      if (!response.ok || !result.ok || typeof result.answer !== "string") {
        state.messages.pop();
        renderMessages();
        showNotice(result.error || "Не удалось получить ответ Gemini.");
        return;
      }

      const toolLabels = {
        search_chat_messages: "поиск",
        get_chat_message_contexts: "проверка источников",
        get_chat_message_context: "контекст",
        count_chat_participants: "подсчёт участников",
        get_chat_pair_interactions: "взаимодействия",
        get_chat_participant_profile: "профили",
      };
      const uniqueTools = [...new Set(result.toolsUsed || [])].map(name => toolLabels[name] || name);
      const metadata = [
        "Gemini · High",
        Number.isFinite(result.durationMs) ? (result.durationMs / 1000).toFixed(1) + " сек" : "",
        Number.isFinite(result.modelCalls) ? result.modelCalls + " вызв. модели" : "",
        Number.isFinite(result.toolCalls) ? result.toolCalls + " инструм." : "",
        result.usage?.totalTokens ? Number(result.usage.totalTokens).toLocaleString("ru-RU") + " токенов" : "",
        uniqueTools.length ? uniqueTools.join(", ") : "",
      ].filter(Boolean).join(" · ");
      state.messages.push({ role: "assistant", content: result.answer, meta: metadata });
      renderMessages();
      const count = Number(result.group?.messageCount || state.labInfo?.database?.messageCount || 0).toLocaleString("ru-RU");
      elements.status.textContent = "Arc2 · " + count + " сообщений · ответ готов · Gemini High";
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
