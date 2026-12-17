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
  games_consumer: Object.freeze({
    label: "Игры и возвраты покупателей",
    publications: ["The Independent", "Radio Times", "Notebookcheck"],
    domains: ["independent.co.uk", "radiotimes.com", "notebookcheck.net"],
  }),
  technology: Object.freeze({
    label: "Технологии",
    publications: ["Reuters", "MIT Technology Review", "IEEE Spectrum"],
    domains: ["reuters.com", "technologyreview.com", "spectrum.ieee.org"],
  }),
});

const CYRILLIC_SUFFIX = "[а-яё]*";
const CATEGORY_MATCHERS = Object.freeze({
  politics: new RegExp(
    "(?:политик|выбор|избират|президент|правительств|парламент|конгресс|сенат|министр|санкци|дипломат|геополит|государств|госдеп|нато|nato|politic|election|president|government|parliament|congress|sanction|diplomac|geopolit|\\bwar\\b|военн" + CYRILLIC_SUFFIX + "|войн" + CYRILLIC_SUFFIX + "|конфликт" + CYRILLIC_SUFFIX + ")",
    "i",
  ),
  games: new RegExp(
    "(?:видеоигр|игров" + CYRILLIC_SUFFIX + "|игр(?:а|ы|е|у|ой|ам|ах)?|гейм|геймдев|gam(?:e|ing|edev)|(?:gta|гта)(?:\\s*[-:]?\\s*\\d+)?|grand theft auto|rockstar(?: games)?|playstation|xbox|nintendo|steam|epic games|fortnite|minecraft|roblox|dlc|патч" + CYRILLIC_SUFFIX + "|релиз" + CYRILLIC_SUFFIX + " игр|game studio|game developer)",
    "i",
  ),
  technology: new RegExp(
    "(?:технолог|искусственн" + CYRILLIC_SUFFIX + " интеллект" + CYRILLIC_SUFFIX + "|нейросет|машинн" + CYRILLIC_SUFFIX + " обучен" + CYRILLIC_SUFFIX + "|(?:^|[^а-яё])ии(?:$|[^а-яё])|\\bai\\b|artificial intelligence|machine learning|deep learning|openai|anthropic|deepseek|mistral|nvidia|процессор" + CYRILLIC_SUFFIX + "|чип" + CYRILLIC_SUFFIX + "|робототех|робот" + CYRILLIC_SUFFIX + "|кибербезопас|программн" + CYRILLIC_SUFFIX + " обеспечен|software|hardware|полупроводник" + CYRILLIC_SUFFIX + "|квантов" + CYRILLIC_SUFFIX + " вычислен" + CYRILLIC_SUFFIX + ")",
    "i",
  ),
});

export function resolveSearchCategories(question) {
  const value = String(question || "");
  const isGamingTopic = CATEGORY_MATCHERS.games.test(value);
  const isConsumerRefundTopic = /(?:возврат|возвраща|вернул|деньг|средств|возмещ|refund|money back|reimburse|chargeback)/i.test(value);
  if (isGamingTopic && isConsumerRefundTopic) return ["games_consumer"];

  const matched = Object.keys(CATEGORY_MATCHERS).filter(
    category => CATEGORY_MATCHERS[category].test(value),
  );
  // General or ambiguous news queries search across the three broad categories,
  // not the specialized consumer-refund source set.
  return matched.length ? matched : ["politics", "games", "technology"];
}

export function buildSearchQuery(question) {
  return String(question || "").trim().slice(0, 500);
}

export function getSearchSourcePolicy(question) {
  return { categories: [], categoryLabels: ["весь интернет"], publications: [], allowedDomains: null };
}
