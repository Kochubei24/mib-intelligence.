// Declarative skill registry: intent, executor, data scope, and permissions.
// The registry selects only known application handlers; it never grants the model
// arbitrary code execution or direct access to external tools.

const SKILLS = [
  {
    id: "community_stats",
    kind: "internal",
    executor: "stats",
    scope: "current_chat",
    permissions: ["chat.read_activity"],
    description: "Calculate message counts and participant activity from the current authorized chat.",
    defaultPeriodHours: 24,
    match: (value) => /(?:статистик|(?:^|[^а-яёa-z])сколько\s+(?:было\s+)?сообщени|количеств\w*\s+сообщени|кто\s+(?:был\s+)?сам\w*\s+активн|сам\w*\s+активн\w*\s+участник|топ[- ]?5|лидер\w*\s+по\s+сообщени)/i.test(value),
  },
  {
    id: "community_summary",
    kind: "internal",
    executor: "summary",
    scope: "current_chat",
    permissions: ["chat.read_messages", "conversation.respond"],
    description: "Summarize recent discussions from messages stored for the current authorized chat.",
    defaultPeriodHours: 6,
    match: (value) => /(?:что\s+(?:интересного\s+)?(?:произошло|обсуждалось|обсуждали|нового)|о\s+чём\s+говорили|сделай\s+(?:кратк\w*\s+)?(?:сводк\w*|обзор\w*)|сводк\w*|обзор\w*\s+(?:чата|обсуждени)|итоги\s+(?:обсуждени|дня))/i.test(value),
  },
  {
    id: "community_history",
    kind: "internal",
    executor: "answer",
    answerMode: "history",
    scope: "current_chat",
    permissions: ["chat.read_messages", "memory.read_approved", "conversation.respond"],
    description: "Answer questions about what community members said, proposed, discussed, or decided using current-chat history and approved memories available to that chat.",
    defaultPeriodHours: 6,
    match: (value) => /(?:что|о чём|кто|какие|когда|почему).{0,100}(?:обсуждал|говорил|написал|предложил|решил|сказал|упоминал|происходил)|(?:обсуждал|говорил|предлагал|решал|упоминал).{0,100}(?:в группе|в чате|в переписке|за последние|сегодня|вчера)|(?:в группе|в чате|в переписке|истори[яи] переписк|истори[яи] сообщества|сообщени[яй] участник|решени[яе] сообщества)|(?:к\s+чему\s+(?:мы\s+)?пришли|помнишь.{0,80}(?:обсуждал|говорил|решал)|что\s+в\s+итоге\s+решили)/i.test(value),
  },
  {
    id: "web_search",
    kind: "external",
    executor: "answer",
    answerMode: "web",
    scope: "public_web",
    permissions: ["web.search_public", "conversation.respond"],
    description: "Search public web results through LangSearch and ground factual claims in selected sources.",
    defaultPeriodHours: 6,
    match: (value) => /(?:поищи|найди|проверь|посмотри|узнай|в интернете|правда\s*,?\s*(?:ли|что)|действительно\s+ли|это\s+правда|свеж(?:ая|ие|ую)\s+(?:информац|данн|новост)|актуальн(?:ая|ые|ую)\s+(?:информац|данн|новост)|последн(?:ие|юю)\s+новост)/i.test(value),
  },
  {
    id: "conversation",
    kind: "internal",
    executor: "answer",
    answerMode: "conversation",
    scope: "current_chat",
    permissions: ["conversation.respond"],
    optionalPermissions: ["web.search_public"],
    description: "Handle ordinary conversation and general questions without invoking a skill-specific data source.",
    defaultPeriodHours: 6,
    match: () => false,
  },
];

export function resolveSkillIntent(question) {
  const value = String(question || "").toLowerCase();
  for (const skill of SKILLS) {
    if (skill.match(value)) return skill.id;
  }
  return "conversation";
}

export function isWebSearchRequest(question) {
  return resolveSkillIntent(question) === "web_search";
}

export function getSkillDefinition(skillId) {
  const skill = SKILLS.find(item => item.id === skillId) || SKILLS[SKILLS.length - 1];
  return {
    id: skill.id,
    kind: skill.kind,
    executor: skill.executor,
    answerMode: skill.answerMode || null,
    scope: skill.scope,
    permissions: [...skill.permissions],
    optionalPermissions: [...(skill.optionalPermissions || [])],
    description: skill.description,
    defaultPeriodHours: skill.defaultPeriodHours,
  };
}

export function getSkillCatalog() {
  return SKILLS.map(skill => getSkillDefinition(skill.id));
}
