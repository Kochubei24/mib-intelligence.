import {
  finalizeHistoryJobStep,
  markHistoryJobFailedStep,
  notifyHistoryJobFailureStep,
  prepareHistoryJobStep,
  processHistoryChunkStep,
  reduceHistoryGroupStep,
  sendHistoryJobResultStep,
} from "./history-analysis-steps.js";

export async function runHistoryAnalysisWorkflow(jobId) {
  "use workflow";

  try {
    const prepared = await prepareHistoryJobStep(jobId);
    let previousCount = prepared.chunkCount;
    let level = 0;

    for (let index = 0; index < prepared.chunkCount; index++) {
      await processHistoryChunkStep(jobId, index);
    }

    while (previousCount > 5) {
      level++;
      const nextCount = Math.ceil(previousCount / 5);
      for (let index = 0; index < nextCount; index++) {
        await reduceHistoryGroupStep(jobId, level, index, previousCount);
      }
      previousCount = nextCount;
    }

    await finalizeHistoryJobStep(jobId, level, previousCount);
    await sendHistoryJobResultStep(jobId);
    return { status: "completed" };
  } catch {
    await markHistoryJobFailedStep(jobId);
    await notifyHistoryJobFailureStep(jobId);
    return { status: "failed" };
  }
}
