// Curated, topic-specific source allowlist for MIB web search.
// These choices reflect editorial standards and subject fit, not a claim that
// any publisher is infallible or has a formally measured false-publication rate.

export const SOURCE_CATEGORIES = Object.freeze({
  politics: Object.freeze({
    label: "Политика",
    publications: ["Reuters", "Associated Press", "BBC News"],
    domains: ["reuters.com", "apnews.com", "bbc.com"],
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
  politics: /(?:политик|выбор|избират|президент|правительств|парламент|конгресс|сенат|министр|санкци|дипломат|геополит|государств|госдеп|нато|nato|politic|election|president|government|parliament|congress|sanction|diplomac|geopolit|war|военн\w*|войн\w*|конфликт\w*)/i,
  games: /(?:видеоигр|игров\w*|игр(?:а|ы|е|у|ой|ам|ах)?|гейм|геймдев|gam(?:e|ing|edev)|playstation|xbox|nintendo|steam|epic games|fortnite|minecraft|roblox|dlc|патч\w*|релиз\w* игр|game studio|game developer)/i,
  technology: /(?:технолог|искусственн\w* интеллект|нейросет|машинн\w* обучен|(?:^|[^а-яё])ии(?:$|[^а-яё])|\bai\b|artificial intelligence|machine learning|deep learning|openai|anthropic|deepseek|mistral|nvidia|процессор\w*|чип\w*|робототех|робот\w*|кибербезопас|программн\w* обеспечен|software|hardware|полупроводник\w*|квантов\w* вычислен)/i,
});

export function resolveSearchCategories(question) {
  const value = String(question || "");
  const matched = Object.keys(CATEGORY_MATCHERS).filter(
    category => CATEGORY_MATCHERS[category].test(value),
  );
  // General or ambiguous news queries search across all three approved categories.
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
