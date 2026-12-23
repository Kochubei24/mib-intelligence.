import { sleep } from "workflow";
import {
  finalizeHistoryJobStep,
  markHistoryJobFailedStep,
  reportHistoryJobFailureToCreatorStep,
  notifyHistoryJobFailureStep,
  releaseHistoryJobProcessingLockStep,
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
    // Let the webhook finish handing ownership to the durable Workflow before
    // a short history can complete; keep the deliberate pause before the final report.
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
    return { status: "completed" };
  } catch (error) {
    await markHistoryJobFailedStep(jobId, executionToken, executionGeneration).catch(() => {});
    const failure = {
      name: String(error?.name || "Error").slice(0, 100),
      message: String(error?.message || error || "History analysis failed").slice(0, 700),
      provider: error?.provider || null,
      status: Number(error?.status) || null,
      code: error?.code || null,
      providerCode: error?.providerCode || null,
      errorType: error?.errorType || null,
      networkDetails: error?.networkDetails || null,
    };
    await reportHistoryJobFailureToCreatorStep(jobId, failure).catch(reportError => {
      console.error("[MIB] Creator diagnostic delivery for failed history Workflow did not complete:", reportError);
    });
    await releaseHistoryJobProcessingLockStep(jobId, executionToken, executionGeneration).catch(() => {});
    await notifyHistoryJobFailureStep(jobId, executionToken, executionGeneration).catch(() => {});
    return { status: "failed" };
  }
}
