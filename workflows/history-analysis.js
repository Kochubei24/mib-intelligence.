import { sleep } from "workflow";
import {
  finalizeHistoryJobStep,
  markHistoryJobFailedStep,
  notifyHistoryJobFailureStep,
  releaseHistoryJobProcessingLockStep,
  processHistoryJobMemoryAfterReleaseStep,
  prepareHistoryJobStep,
  processHistoryChunkStep,
  reduceHistoryGroupStep,
  prepareHistoryJobDeliveryStep,
  sendHistoryJobResultPartStep,
  completeHistoryJobDeliveryStep,
} from "./history-analysis-steps.js";

export async function runHistoryAnalysisWorkflow(jobId, executionToken, executionGeneration) {
  "use workflow";

  try {
    // The webhook sends its acknowledgement after a short human-style delay.
    // Suspend briefly so the acknowledgement is delivered before the final report.
    await sleep("8s");

    const prepared = await prepareHistoryJobStep(jobId, executionToken, executionGeneration);
    if (!prepared.deliveryOnly) {
      let previousCount = prepared.chunkCount;
      let level = 0;

      for (let index = 0; index < prepared.chunkCount; index++) {
        await processHistoryChunkStep(jobId, index, executionToken, executionGeneration);
      }

      while (previousCount > 5) {
        level++;
        const nextCount = Math.ceil(previousCount / 5);
        for (let index = 0; index < nextCount; index++) {
          await reduceHistoryGroupStep(jobId, level, index, previousCount, executionToken, executionGeneration);
        }
        previousCount = nextCount;
      }

      await finalizeHistoryJobStep(jobId, level, previousCount, executionToken, executionGeneration);
    }
    const delivery = await prepareHistoryJobDeliveryStep(jobId, executionToken, executionGeneration);
    for (let index = 0; index < delivery.partCount; index++) {
      await sendHistoryJobResultPartStep(jobId, index, executionToken, executionGeneration);
    }
    if (delivery.partCount > 0) await completeHistoryJobDeliveryStep(jobId, executionToken, executionGeneration);
    await releaseHistoryJobProcessingLockStep(jobId, executionToken, executionGeneration);
    await notifyHistoryJobFailureStep(jobId, executionToken, executionGeneration);
    await processHistoryJobMemoryAfterReleaseStep(jobId, executionToken, executionGeneration);
    return { status: "completed" };
  } catch {
    await markHistoryJobFailedStep(jobId, executionToken, executionGeneration).catch(() => {});
    await releaseHistoryJobProcessingLockStep(jobId, executionToken, executionGeneration).catch(() => {});
    await notifyHistoryJobFailureStep(jobId, executionToken, executionGeneration).catch(() => {});
    await processHistoryJobMemoryAfterReleaseStep(jobId, executionToken, executionGeneration).catch(() => {});
    return { status: "failed" };
  }
}
