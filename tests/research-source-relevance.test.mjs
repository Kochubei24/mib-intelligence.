import test from "node:test";
import assert from "node:assert/strict";
import { isResearchSourceRelevantToAspect } from "../src/research-completeness.js";

const displayNameAspect = {
  id: "display_name",
  searchTerms: ["Archero_support", "Советник", "подписать", "имя", "отображаемое имя"],
};

test("Archero helper naming discussion is distinct from unrelated uses of name and rename words", () => {
  assert.equal(isResearchSourceRelevantToAspect({
    text: "Впринципе его можно так и подписать. А то Archero_support, имя Советник не очевидно.",
  }, displayNameAspect), true);

  for (const text of [
    "Что изменить? Молния и лед остались) куда их пихнуть?",
    "Роджа)) я всегда назвала роха почему то",
    "Поменять на Дракула, Отто, Тор",
  ]) {
    assert.equal(isResearchSourceRelevantToAspect({ text }, displayNameAspect), false, text);
  }
});

test("Archero presentation and interaction aspects require their own source anchors", () => {
  const announcement = "— помощник по Archero 2. Спросить: «Советник, ...» или через @archero_helper_bot или ответом на его сообщение. /summary — что было в чате.";
  assert.equal(isResearchSourceRelevantToAspect({ text: announcement }, { id: "bot_presentation" }), true);
  assert.equal(isResearchSourceRelevantToAspect({ text: announcement }, { id: "interaction_commands" }), true);
  assert.equal(isResearchSourceRelevantToAspect({ text: "Не качай больше банки." }, { id: "bot_presentation" }), false);
});

test("message 47554 is relevant to invocation, not a display-name proposal", () => {
  const source = {
    text: "И вам если че не нужно вечно тегать сообщение бота, чтоб что-то спросить. Можно просто обратиться к нему на «Советник».",
  };
  assert.equal(isResearchSourceRelevantToAspect(source, { id: "interaction_commands" }), true);
  assert.equal(isResearchSourceRelevantToAspect(source, displayNameAspect), false);
});

test("unclassified aspects retain exact distinctive-term matching and generic legacy compatibility", () => {
  assert.equal(isResearchSourceRelevantToAspect(
    { text: "Gemini возвращает HTTP 503 high demand." },
    { id: "provider_failures", searchTerms: ["Gemini 503", "высокая нагрузка"] },
  ), true);
  assert.equal(isResearchSourceRelevantToAspect(
    { text: "Просто поменять имя на другое." },
    { id: "generic", searchTerms: ["имя", "поменять"] },
  ), true);
  assert.equal(isResearchSourceRelevantToAspect(
    { text: "Любое содержимое." },
    { id: "legacy_without_terms" },
  ), true);
});
