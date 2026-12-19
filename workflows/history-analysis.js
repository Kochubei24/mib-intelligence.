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

export async function runHistoryAnalysisWorkflow(jobId) {
  "use workflow";

  try {
    // The webhook sends its acknowledgement after a short human-style delay.
    // Suspend briefly so the acknowledgement is delivered before the final report.
    await sleep("8s");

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
    const delivery = await prepareHistoryJobDeliveryStep(jobId);
    for (let index = 0; index < delivery.partCount; index++) {
      await sendHistoryJobResultPartStep(jobId, index);
    }
    if (delivery.partCount > 0) await completeHistoryJobDeliveryStep(jobId);
    await notifyHistoryJobFailureStep(jobId);
    await releaseHistoryJobProcessingLockStep(jobId);
    await processHistoryJobMemoryAfterReleaseStep(jobId);
    return { status: "completed" };
  } catch {
    await markHistoryJobFailedStep(jobId).catch(() => {});
    await notifyHistoryJobFailureStep(jobId).catch(() => {});
    await releaseHistoryJobProcessingLockStep(jobId).catch(() => {});
    await processHistoryJobMemoryAfterReleaseStep(jobId).catch(() => {});
    return { status: "failed" };
  }
}
