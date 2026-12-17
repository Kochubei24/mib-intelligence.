import test from "node:test";
import assert from "node:assert/strict";
import { getSkillCatalog, getSkillDefinition, resolveSkillIntent } from "../src/skills.js";

test("routes the main intent families to distinct skills", () => {
  assert.equal(resolveSkillIntent("Миб, сколько сообщений было за сутки?"), "community_stats");
  assert.equal(resolveSkillIntent("Миб, сделай обзор обсуждения"), "community_summary");
  assert.equal(resolveSkillIntent("Миб, к чему мы пришли насчёт дирижаблей?"), "community_history");
  assert.equal(resolveSkillIntent("Миб, поищи последние новости об ИИ"), "web_search");
  assert.equal(resolveSkillIntent("Миб, а правда, что люди массово возвращают деньги за GTA 6?"), "web_search");
  assert.equal(resolveSkillIntent("Миб, действительно ли это произошло?"), "web_search");
  assert.equal(resolveSkillIntent("Миб, как настроение?"), "conversation");
});

test("skill definitions expose explicit executor, scope, and permissions", () => {
  const web = getSkillDefinition("web_search");
  assert.equal(web.executor, "answer");
  assert.equal(web.answerMode, "web");
  assert.equal(web.scope, "public_web");
  assert.deepEqual(web.optionalPermissions, []);
  assert.deepEqual(web.permissions, ["web.search_public", "conversation.respond"]);

  const conversation = getSkillDefinition("conversation");
  assert.ok(conversation.optionalPermissions.includes("web.search_public"));

  const history = getSkillDefinition("community_history");
  assert.equal(history.answerMode, "history");
  assert.equal(history.scope, "current_chat");
  assert.ok(history.permissions.includes("memory.read_approved"));
  assert.ok(history.permissions.includes("conversation.respond"));
});

test("unknown skill IDs safely resolve to ordinary conversation", () => {
  assert.equal(getSkillDefinition("not-a-skill").id, "conversation");
  assert.equal(getSkillCatalog().length, 5);
});
