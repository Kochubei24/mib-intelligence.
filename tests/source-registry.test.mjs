import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSearchQuery,
  getSearchSourcePolicy,
  resolveSearchCategories,
} from "../src/source-registry.js";

test("routes politics queries only to the politics source set", () => {
  const policy = getSearchSourcePolicy("Поищи последние новости о выборах и политике");
  assert.deepEqual(policy.categories, ["politics"]);
  assert.deepEqual(policy.allowedDomains, ["reuters.com", "apnews.com", "bbc.com"]);
  assert.deepEqual(policy.publications, ["Reuters", "Associated Press", "BBC News"]);
});

test("routes gaming queries only to the gaming source set", () => {
  const policy = getSearchSourcePolicy("Найди последние новости об играх и обновлениях Steam");
  assert.deepEqual(policy.categories, ["games"]);
  assert.deepEqual(policy.allowedDomains, ["ign.com", "gamesindustry.biz", "gamedeveloper.com"]);
});

test("routes artificial intelligence queries to technology sources", () => {
  const aiPolicy = getSearchSourcePolicy("Последние новости о развитии искусственного интеллекта");
  const russianAbbreviationPolicy = getSearchSourcePolicy("Что нового в сфере ИИ?");
  assert.deepEqual(aiPolicy.categories, ["technology"]);
  assert.deepEqual(russianAbbreviationPolicy.categories, ["technology"]);
  assert.deepEqual(aiPolicy.allowedDomains, [
    "reuters.com", "technologyreview.com", "spectrum.ieee.org",
  ]);
});

test("allows multi-category searches without opening the source list", () => {
  const categories = resolveSearchCategories("Политика искусственного интеллекта в игровой индустрии");
  assert.deepEqual(categories, ["politics", "games", "technology"]);
});

test("uses only the three configured categories for generic news searches", () => {
  const policy = getSearchSourcePolicy("Поищи последние новости");
  assert.deepEqual(policy.categories, ["politics", "games", "technology"]);
  assert.equal(policy.allowedDomains.length, 8);
  assert.ok(policy.allowedDomains.every(domain => [
    "reuters.com", "apnews.com", "bbc.com",
    "ign.com", "gamesindustry.biz", "gamedeveloper.com",
    "technologyreview.com", "spectrum.ieee.org",
  ].includes(domain)));
});

test("routes Cyrillic GTA 6 refund questions only to gaming sources", () => {
  const question = "Миб, а правда, что люди стали массово возвращать деньги за ГТА 6?";
  const policy = getSearchSourcePolicy(question);
  assert.deepEqual(policy.categories, ["games_consumer"]);
  assert.deepEqual(policy.allowedDomains, ["independent.co.uk", "radiotimes.com", "notebookcheck.net"]);
  assert.match(buildSearchQuery(question, policy.categories), /GTA 6 refunds.*money back.*mass refunds/i);
});

test("routes GTA 6 refund rumours to consumer-focused gaming sources", () => {
  const policy = getSearchSourcePolicy("Правда ли, что начались массовые возвраты GTA 6?");
  assert.deepEqual(policy.categories, ["games_consumer"]);
  assert.deepEqual(policy.allowedDomains, ["independent.co.uk", "radiotimes.com", "notebookcheck.net"]);
});

test("keeps ordinary GTA 6 news in the core gaming source set", () => {
  const policy = getSearchSourcePolicy("Поищи новости о GTA 6");
  assert.deepEqual(policy.categories, ["games"]);
  assert.deepEqual(policy.allowedDomains, ["ign.com", "gamesindustry.biz", "gamedeveloper.com"]);
});

test("turns broad gaming-news requests into a focused recent-news search", () => {
  const question = "Миб, поищи последние новости игровой индустрии.";
  const categories = resolveSearchCategories(question);
  assert.deepEqual(categories, ["games"]);
  assert.match(buildSearchQuery(question, categories), /latest video game industry news/);
});

test("preserves specific gaming questions as search queries", () => {
  const question = "Правда ли, что GTA 6 выйдет на ПК?";
  const categories = resolveSearchCategories(question);
  assert.deepEqual(categories, ["games"]);
  assert.equal(buildSearchQuery(question, categories), question);
});
