import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { getSkillCatalog, getSkillDefinition, resolveSkillIntent } from "../src/skills.js";

test("only chat-local deterministic operations use keyword routing", () => {
  assert.equal(resolveSkillIntent("Миб, сколько сообщений было за сутки?"), "community_stats");
  assert.equal(resolveSkillIntent("Миб, сделай обзор обсуждения"), "community_summary");
  assert.equal(resolveSkillIntent("Миб, к чему мы пришли насчёт дирижаблей?"), "community_history");
  assert.equal(resolveSkillIntent("Миб, проанализируй всю историю чата"), "community_history");
  assert.equal(resolveSkillIntent("Миб, что было за последние 500 сообщений?"), "community_history");
  assert.equal(resolveSkillIntent("Миб, что обсуждали за последние 2000 сообщений?"), "community_history");
  assert.equal(resolveSkillIntent("Сделай полный анализ переписки за всё время"), "community_history");
  assert.equal(resolveSkillIntent("Миб, поищи последние новости об ИИ"), "conversation");
  assert.equal(resolveSkillIntent("Миб, а правда, что люди массово возвращают деньги за GTA 6?"), "conversation");
  assert.equal(resolveSkillIntent("Миб, действительно ли это произошло?"), "conversation");
  assert.equal(resolveSkillIntent("Миб, как настроение?"), "conversation");
});

test("conversation and history permissions stay minimal", () => {
  const conversation = getSkillDefinition("conversation");
  assert.equal(conversation.executor, "answer");
  assert.equal(conversation.scope, "current_chat");
  assert.deepEqual(conversation.permissions, ["conversation.respond"]);
  assert.deepEqual(conversation.optionalPermissions, []);

  const history = getSkillDefinition("community_history");
  assert.equal(history.answerMode, "history");
  assert.equal(history.scope, "current_chat");
  assert.deepEqual(history.permissions, ["chat.read_messages", "conversation.respond"]);
});

test("unknown skill IDs safely resolve to ordinary conversation", () => {
  assert.equal(getSkillDefinition("not-a-skill").id, "conversation");
  assert.equal(getSkillCatalog().length, 4);
});


test("full-history skill execution forwards the global lock handoff to the Workflow starter", async () => {
  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  const executeSkillStart = source.indexOf("async function executeSkill");
  const buildAnswerStart = source.indexOf("async function buildAnswer", executeSkillStart);
  assert.ok(executeSkillStart >= 0 && buildAnswerStart > executeSkillStart);
  const executeSkillSource = source.slice(executeSkillStart, buildAnswerStart);
  assert.match(executeSkillSource, /processingLockToken:\s*options\.processingLockToken/);
  assert.match(executeSkillSource, /onProcessingLockHandoff:\s*options\.onProcessingLockHandoff/);
});
