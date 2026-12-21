import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function read(path) {
  return readFile(new URL("../" + path, import.meta.url), "utf8");
}

test("participant and group memory synthesis is manual; runtime keeps memory retrieval", async () => {
  const [vercelText, nitro, index, recovery, packageText, workflow, readme] = await Promise.all([
    read("vercel.json"),
    read("nitro.config.ts"),
    read("src/index.js"),
    read("server/recover-history-jobs.js"),
    read("package.json"),
    read(".github/workflows/test.yml"),
    read("README.md"),
  ]);

  const vercel = JSON.parse(vercelText);
  assert.deepEqual(
    Object.keys(vercel.schedules).sort(),
    ["history-artifact-cleanup", "history-workflow-recovery"],
  );
  assert.doesNotMatch(nitro, /daily-learning/);
  assert.doesNotMatch(index, /isDailyLearningQuietWindow|startDailyLearningWorkflow|processChatPersonalityMemory|processPendingParticipantProfiles|processChatMemory|processPendingChatMemories/);
  assert.doesNotMatch(recovery, /startDailyLearningWorkflow|processPendingParticipantProfiles|processPendingChatMemories|processChatPersonalityMemory|processChatMemory/);

  // MIB must continue reading the saved memory even though it no longer builds it.
  assert.match(index, /getRelevantTopicMemory/);
  assert.match(index, /getParticipantProfileContext/);
  assert.doesNotMatch(packageText, /daily-learning|eval:personality-memory/);
  assert.doesNotMatch(workflow, /personality-memory-eval\.mjs/);
  assert.match(readme, /Profile and group-memory synthesis is manual and Creator-triggered/);
});
