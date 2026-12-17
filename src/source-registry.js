// Curated, topic-specific source allowlist for MIB web search.
// These are editorial source choices, not a claim that any publisher is infallible.

export const SOURCE_CATEGORIES = Object.freeze({
  politics: Object.freeze({
    label: "Политика",
    publications: ["Reuters", "Associated Press", "BBC News"],
    domains: ["reuters.com", "apnews.com", "bbc.com", "bbc.co.uk"],
  }),
  games: Object.freeze({
    label: "Игры",
    publications: ["IGN", "GamesIndustry.biz", "Game Developer"],
    domains: ["ign.com", "gamesindustry.biz", "gamedeveloper.com"],
  }),
  technology: Object.freeze({
    label: "Технологии",
    publications: ["Reuters", "MIT Technology Review", "IEEE Spectrum"],
    domains: ["reuters.com", "technologyreview.com", "spectrum.ieee.org"],
  }),
});

const CATEGORY_MATCHERS = Object.freeze({
  politics: /(?:политик|выбор|избират|президент|правительств|парламент|конгресс|сенат|министр|санкци|дипломат|геополит|государств|госдеп|нато|nato|politic|election|president|government|parliament|congress|sanction|diplomac|geopolit|war|военнw*|войнw*|конфликтw*)/i,
  games: /(?:видеоигр|игровw*|игр(?:а|ы|е|у|ой|ам|ах)?|гейм|геймдев|gam(?:e|ing|edev)|playstation|xbox|nintendo|steam|epic games|fortnite|minecraft|roblox|dlc|патчw*|релизw* игр|game studio|game developer)/i,
  technology: /(?:технолог|искусственнw* интеллект|нейросет|машиннw* обучен|\bai\b|artificial intelligence|machine learning|deep learning|openai|anthropic|deepseek|mistral|nvidia|процессорw*|чипw*|робототех|роботw*|кибербезопас|программнw* обеспечен|software|hardware|полупроводникw*|квантовw* вычислен)/i,
});

export function resolveSearchCategories(question) {
  const value = String(question || "");
  const matched = Object.keys(CATEGORY_MATCHERS).filter(
    category => CATEGORY_MATCHERS[category].test(value),
  );
  // Unclassified/general news queries search across the three approved categories.
  return matched.length ? matched : Object.keys(SOURCE_CATEGORIES);
}

export function getSearchSourcePolicy(question) {
  const categories = resolveSearchCategories(question);
  const domains = [...new Set(
    categories.flatMap(category => SOURCE_CATEGORIES[category].domains),
  )];
  return {
    categories,
    categoryLabels: categories.map(category => SOURCE_CATEGORIES[category].label),
    publications: [...new Set(
      categories.flatMap(category => SOURCE_CATEGORIES[category].publications),
    )],
    allowedDomains: domains,
  };
}
