const ALLOWED_TAGS = new Set(["b","strong","i","em","u","ins","s","strike","del","code","pre"]);
const MAX_TEMPLATE_LENGTH = 3500;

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
  if (/<[^>]*>/.test(withoutTags)) return null;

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
