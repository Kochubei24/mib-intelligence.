import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function read(path) {
  return readFile(new URL("../" + path, import.meta.url), "utf8");
}

test("participant and group memory synthesis is manual; runtime keeps memory retrieval", async () => {
  const [vercelText, nitro, index, recovery, packageText, workflow, readme,
    personalityMemory, thematicMemory, controlApp] = await Promise.all([
    read("vercel.json"),
    read("nitro.config.ts"),
    read("src/index.js"),
    read("server/recover-history-jobs.js"),
    read("package.json"),
    read(".github/workflows/test.yml"),
    read("README.md"),
    read("src/personality-memory.js"),
    read("src/thematic-memory.js"),
    read("public/control/app.js"),
  ]);

  const vercel = JSON.parse(vercelText);
  assert.deepEqual(
    Object.keys(vercel.schedules).sort(),
    ["history-artifact-cleanup", "history-workflow-recovery"],
  );
  assert.doesNotMatch(nitro, /daily-learning/);
  assert.doesNotMatch(index, /isDailyLearningQuietWindow|startDailyLearningWorkflow|processChatPersonalityMemory|processPendingParticipantProfiles|processChatMemory|processPendingChatMemories/);
  assert.doesNotMatch(recovery, /startDailyLearningWorkflow|processPendingParticipantProfiles|processPendingChatMemories|processChatPersonalityMemory|processChatMemory/);
  assert.doesNotMatch(personalityMemory, /runChatModel|GEMINI_API_KEY|provider: ["']gemini["']/);
  assert.doesNotMatch(thematicMemory, /runChatModel|GEMINI_API_KEY|provider: ["']gemini["']/);
  assert.match(personalityMemory, /manual_runner_required/);
  assert.match(thematicMemory, /manual_runner_required/);
  assert.match(controlApp, /Обновление по запросу Творца/);
  assert.match(controlApp, /РЕЖИМ ОБНОВЛЕНИЯ/);
  assert.doesNotMatch(controlApp, /memory\.pendingCommunities|memory\.dueCommunities|learning\.needsProcessing|personalityPending/);

  // MIB must continue reading the saved memory even though it no longer builds it.
  assert.match(index, /getRelevantTopicMemory/);
  assert.match(index, /getParticipantProfileContext/);
  assert.doesNotMatch(packageText, /daily-learning|eval:personality-memory/);
  assert.doesNotMatch(workflow, /personality-memory-eval\.mjs/);
  assert.match(readme, /Profile and group-memory synthesis is manual and Creator-triggered/);
});
