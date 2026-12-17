// MIB skill registry: one place for intent routing and capability metadata.
// Skills are dispatched by the application; this registry does not grant permissions
// or let the model execute arbitrary code.

const SKILLS = [
  {
    id: "community_stats",
    kind: "internal",
    description: "Calculate message counts and participant activity from the authorized group's D1 history.",
    defaultPeriodHours: 24,
    match: (value) => /(?:статистик|(?:^|[^а-яёa-z])сколько\\s+(?:было\\s+)?сообщени|количеств\\w*\\s+сообщени|кто\\s+(?:был\\s+)?сам\\w*\\s+активн|сам\\w*\\s+активн\\w*\\s+участник|топ[- ]?5|лидер\\w*\\s+по\\s+сообщени)/i.test(value),
  },
  {
    id: "community_summary",
    kind: "internal",
    description: "Summarize recent discussions from messages stored for the authorized group.",
    defaultPeriodHours: 6,
    match: (value) => /(?:что\\s+(?:интересного\\s+)?(?:произошло|обсуждалось|обсуждали|нового)|о\\s+чём\\s+говорили|сделай\\s+(?:кратк\\w*\\s+)?(?:сводк\\w*|обзор\\w*)|сводк\\w*|обзор\\w*\\s+(?:чата|обсуждени)|итоги\\s+(?:обсуждени|дня))/i.test(value),
  },
  {
    id: "community_history",
    kind: "internal",
    description: "Answer questions about what community members said, proposed, discussed, or decided using stored messages and approved memories.",
    defaultPeriodHours: 6,
    match: (value) => /(?:что|о чём|кто|какие|когда|почему).{0,100}(?:обсуждал|говорил|написал|предложил|решил|сказал|упоминал|происходил)|(?:обсуждал|говорил|предлагал|решал|упоминал).{0,100}(?:в группе|в чате|в переписке|за последние|сегодня|вчера)|(?:в группе|в чате|в переписке|истори[яи] переписк|истори[яи] сообщества|сообщени[яй] участник|решени[яе] сообщества)|(?:к\\s+чему\\s+(?:мы\\s+)?пришли|помнишь.{0,80}(?:обсуждал|говорил|решал)|что\\s+в\\s+итоге\\s+решили)/i.test(value),
  },
  {
    id: "web_search",
    kind: "external",
    description: "Search the public web through the configured LangSearch integration and ground answers in returned sources.",
    defaultPeriodHours: 6,
    match: (value) => /(?:поищи|найди|проверь|посмотри|узнай|в интернете|свеж(?:ая|ие|ую)\\s+(?:информац|данн|новост)|актуальн(?:ая|ые|ую)\\s+(?:информац|данн|новост)|последн(?:ие|юю)\\s+новост)/i.test(value),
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

export function getSkillCatalog() {
  return SKILLS.map(({ id, kind, description, defaultPeriodHours }) => ({
    id, kind, description, defaultPeriodHours,
  }));
}
