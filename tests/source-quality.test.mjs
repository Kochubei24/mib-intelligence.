import test from "node:test";
import assert from "node:assert/strict";
import {
  classifySourceHost,
  diagnoseSearchResults,
  hasValidSearchCitations,
  selectTrustedSearchSources,
} from "../src/source-quality.js";

const NOW = Date.parse("2026-12-17T10:00:00.000Z");
const recent = "2026-12-15T09:00:00.000Z";
const text = "This article contains enough substantive page text to support a factual summary, including what happened, who announced it, and the relevant details.";

function article(host, overrides = {}) {
  return {
    name: `A specific report from ${host}`,
    url: `https://${host}/technology/ai/report-2026`,
    datePublished: recent,
    text,
    ...overrides,
  };
}

test("classifies recognizable primary and independent domains", () => {
  assert.equal(classifySourceHost("blog.openai.com"), "primary");
  assert.equal(classifySourceHost("www.reuters.com"), "independent");
  assert.equal(classifySourceHost("unknown-example.test"), null);
});

test("selects a primary source and one independent source", () => {
  const results = [
    article("reuters.com"),
    article("openai.com"),
    article("bbc.com"),
    article("unknown-example.test"),
  ];
  const selected = selectTrustedSearchSources(results, { nowMs: NOW });
  assert.equal(selected.length, 2);
  assert.equal(selected[0].sourceType, "primary");
  assert.equal(selected[0].host, "openai.com");
  assert.equal(selected[1].sourceType, "independent");
  assert.equal(selected[1].host, "reuters.com");
});

test("rejects stale, undated-by-default, future, directory, and unsupported pages", () => {
  const results = [
    article("openai.com", { datePublished: "2026-10-01T00:00:00Z" }),
    article("reuters.com", { datePublished: undefined, publishedDate: undefined }),
    article("bbc.com", { datePublished: "2027-01-01T00:00:00Z" }),
    article("nature.com", { url: "https://nature.com/topics/artificial-intelligence" }),
    article("unknown-example.test"),
  ];
  assert.deepEqual(selectTrustedSearchSources(results, { nowMs: NOW }), []);
});

test("deduplicates domains and never pads a lone primary source", () => {
  const results = [
    article("openai.com"),
    article("www.openai.com", { url: "https://www.openai.com/blog/another-report" }),
    article("unknown-example.test"),
  ];
  const selected = selectTrustedSearchSources(results, { nowMs: NOW });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].sourceType, "primary");
});

test("keeps at most two independent publishers when no primary source exists", () => {
  const selected = selectTrustedSearchSources(
    [article("reuters.com"), article("apnews.com"), article("bbc.com")],
    { nowMs: NOW },
  );
  assert.equal(selected.length, 2);
  assert.ok(selected.every(item => item.sourceType === "independent"));
});

test("requires citations and rejects references outside the supplied source set", () => {
  assert.equal(hasValidSearchCitations("Подтверждено [1].", 1), true);
  assert.equal(hasValidSearchCitations("Сопоставление [1] и [2].", 2), true);
  assert.equal(hasValidSearchCitations("Ссылка [3].", 2), false);
  assert.equal(hasValidSearchCitations("Утверждение без ссылки.", 2), false);
  assert.equal(hasValidSearchCitations("[1]", 0), false);
});

test("uses LangSearch freshness as a labelled fallback when publication date is missing", () => {
  const undated = article("reuters.com", { datePublished: undefined, publishedDate: undefined });
  const selected = selectTrustedSearchSources([undated], {
    nowMs: NOW,
    trustFreshnessFilter: true,
  });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].dateBasis, "search_filter");
  assert.match(selected[0].date, /oneMonth/);
  assert.equal(selected[0].publishedAt, null);
});

test("rejects explicitly stale dates even when the search freshness filter is enabled", () => {
  const stale = article("reuters.com", { datePublished: "2026-10-01T00:00:00Z" });
  assert.deepEqual(selectTrustedSearchSources([stale], {
    nowMs: NOW,
    trustFreshnessFilter: true,
  }), []);
});

test("recovers a publication date from the opening of page text", () => {
  const datedText = article("reuters.com", {
    datePublished: undefined,
    text: "December 15, 2026 — This article contains enough substantive page text to support a factual summary, including what happened, who announced it, and the relevant details.",
  });
  const selected = selectTrustedSearchSources([datedText], { nowMs: NOW });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].dateBasis, "page_text");
  assert.equal(selected[0].publishedAt, Date.parse("December 15, 2026"));
  const diagnostic = diagnoseSearchResults([datedText], { nowMs: NOW });
  assert.equal(diagnostic.recentByPageText, 1);
  assert.equal(diagnostic.eligible, 1);
});

test("diagnoses why search results are rejected", () => {
  const results = [
    article("unknown-publisher.test"),
    article("reuters.com", { text: "Too short" }),
    article("bbc.com", { datePublished: "2026-10-01T00:00:00Z" }),
  ];
  const diagnostic = diagnoseSearchResults(results, {
    nowMs: NOW,
    trustFreshnessFilter: true,
  });
  assert.equal(diagnostic.received, 3);
  assert.equal(diagnostic.validUrls, 3);
  assert.equal(diagnostic.articlePages, 3);
  assert.equal(diagnostic.recognizedDomains, 2);
  assert.equal(diagnostic.shortText, 1);
  assert.equal(diagnostic.stale, 1);
  assert.deepEqual(diagnostic.unrecognizedDomains, ["unknown-publisher.test"]);
});

test("topic allowlists select at most three approved publishers and reject every other domain", () => {
  const allowedDomains = ["ign.com", "gamesindustry.biz", "gamedeveloper.com"];
  const results = [
    article("unknown-example.test"),
    article("ign.com"),
    article("gamesindustry.biz"),
    article("gamedeveloper.com"),
    article("reuters.com"),
  ];
  const selected = selectTrustedSearchSources(results, {
    nowMs: NOW,
    maxSources: 3,
    allowedDomains,
    trustFreshnessFilter: true,
  });
  assert.equal(selected.length, 3);
  assert.deepEqual(selected.map(item => item.host), [
    "ign.com", "gamesindustry.biz", "gamedeveloper.com",
  ]);
  assert.ok(selected.every(item => item.sourceType === "approved"));
});

test("rejects same-game articles that do not address the queried refund claim", () => {
  const allowedDomains = ["ign.com", "gamesindustry.biz", "gamedeveloper.com"];
  const question = "А правда, что люди стали массово возвращать деньги за GTA 6?";
  const unrelated = [
    article("ign.com", {
      name: "GTA 6 Finds an Unlikely Fanbase in a French Retirement Home",
      text: "GTA 6 has found fans in a retirement home. " + text,
    }),
    article("gamesindustry.biz", {
      name: "43 Army Members Reenlisted in Exchange for Paid Time Off to Play GTA 6",
      text: "Army members reenlisted for paid time off to play GTA 6. " + text,
    }),
    article("gamedeveloper.com", {
      name: "GTA 6 Has Gorgeous Glasses You Can't Buy",
      text: "Players are seeking glasses in GTA 6. " + text,
    }),
  ];
  assert.deepEqual(selectTrustedSearchSources(unrelated, {
    nowMs: NOW, maxSources: 3, allowedDomains, question,
  }), []);
  const diagnostic = diagnoseSearchResults(unrelated, {
    nowMs: NOW, allowedDomains, question,
  });
  assert.equal(diagnostic.relevanceRejected, 3);

  const relevant = article("ign.com", {
    name: "GTA 6 players ask for their money back after launch",
    text: "Players are asking for their money back after launch. " + text,
  });
  const selected = selectTrustedSearchSources([relevant], {
    nowMs: NOW, maxSources: 3, allowedDomains, question,
  });
  assert.equal(selected.length, 1);
  assert.match(selected[0].title, /money back/i);

  // A relevant report may describe the circumstances behind refunds without
  // repeating the literal word "refund" in the extracted page text.
  const contextual = article("radiotimes.com", {
    name: "GTA 6 players report PS5 crashes and technical problems",
    text: "Some GTA 6 players are experiencing technical problems and repeated crashes on PlayStation 5. " + text,
  });
  const contextualSelected = selectTrustedSearchSources([contextual], {
    nowMs: NOW,
    maxSources: 3,
    allowedDomains: ["independent.co.uk", "radiotimes.com", "notebookcheck.net"],
    question,
  });
  assert.equal(contextualSelected.length, 1);
  assert.equal(contextualSelected[0].host, "radiotimes.com");
});

test("topic diagnostics recognize only the supplied category domains", () => {
  const diagnostic = diagnoseSearchResults([
    article("ign.com"),
    article("gamesindustry.biz"),
    article("reuters.com"),
  ], {
    nowMs: NOW,
    allowedDomains: ["ign.com", "gamesindustry.biz", "gamedeveloper.com"],
    trustFreshnessFilter: true,
  });
  assert.equal(diagnostic.recognizedDomains, 2);
  assert.equal(diagnostic.eligible, 2);
  assert.deepEqual(diagnostic.unrecognizedDomains, ["reuters.com"]);
});
