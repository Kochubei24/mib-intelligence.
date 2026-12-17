import test from "node:test";
import assert from "node:assert/strict";
import { selectTrustedSearchSources, hasValidSearchCitations, diagnoseSearchResults } from "../src/source-quality.js";

test("keeps useful sources outside a hard-coded publisher allowlist", () => {
  const rows = [
    {
      name: "A useful historical profile",
      url: "https://example.org/articles/profile",
      text: "A sufficiently detailed article about the subject and their documented life, work, ideas, and historical influence. ".repeat(2),
      datePublished: "2018-04-12",
    },
    {
      name: "Official source",
      url: "https://www.nasa.gov/news/example",
      text: "A sufficiently detailed official article with information about the subject, the event, and its background. ".repeat(2),
    },
  ];
  const selected = selectTrustedSearchSources(rows, { maxSources: 3, allowUndated: true });
  assert.equal(selected.length, 2);
  assert.equal(selected[0].sourceType, "primary");
  assert.equal(selected[1].sourceType, "unclassified");
  assert.equal(selected[1].date, "2018-04-12");
});

test("rejects malformed URLs, directory pages, and empty snippets", () => {
  const rows = [
    { name: "No protocol", url: "javascript:alert(1)", text: "Long enough text ".repeat(10) },
    { name: "Category", url: "https://example.org/category/news", text: "Long enough text ".repeat(10) },
    { name: "Short", url: "https://example.org/story", text: "Too short" },
  ];
  assert.deepEqual(selectTrustedSearchSources(rows, { allowUndated: true }), []);
});

test("allows undated results but labels the missing date honestly", () => {
  const rows = [{
    name: "Undated page",
    url: "https://example.org/story",
    text: "A sufficiently detailed page with useful context and facts that can be reviewed by the model. ".repeat(2),
  }];
  const selected = selectTrustedSearchSources(rows, { allowUndated: true });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].date, "не указана");
});

test("validates citation markers against the available source count", () => {
  assert.equal(hasValidSearchCitations("Факт [1] и уточнение [2].", 2), true);
  assert.equal(hasValidSearchCitations("Факт [3].", 2), false);
  assert.equal(hasValidSearchCitations("Факт без ссылки.", 2), false);
});


test("diagnostics count useful unclassified publishers as eligible", () => {
  const rows = [{
    name: "Useful article",
    url: "https://independent-example.org/story",
    text: "A sufficiently detailed article with substantive information, context, and evidence for the topic. ".repeat(2),
  }];
  const report = diagnoseSearchResults(rows, { allowUndated: true });
  assert.equal(report.eligible, 1);
  assert.deepEqual(report.unrecognizedDomains, ["independent-example.org"]);
});
