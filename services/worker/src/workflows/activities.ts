import { ActivityCancellationType, proxyActivities } from "@temporalio/workflow";
import type * as activities from "../activities.ts";

export const { activate } = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 hours",
  heartbeatTimeout: "40 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: {
    initialInterval: "5 seconds",
    backoffCoefficient: 2,
    maximumInterval: "2 minutes",
    maximumAttempts: 50,
  },
});
export const { finish } = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  scheduleToCloseTimeout: "24 hours",
  retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumInterval: "2 minutes" },
});
export const {
  triggerPlaybookRun,
  notifyFeatureStage,
  notifyCalculatorPromotionStage,
  notifyMemoryChangeStage,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  retry: { initialInterval: "2 seconds", maximumAttempts: 20 },
});
export const {
  getFeatureRequest,
  applyFeatureRequest,
  revertFeatureRequest,
  expireFeatureRequest,
  getCalculatorPromotion,
  applyCalculatorPromotion,
  expireCalculatorPromotion,
  getMemoryChangeRequest,
  applyMemoryChangeRequest,
  expireMemoryChangeRequest,
  tendJob,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumInterval: "5 minutes" },
});
export const { titleSession, extractTurnMemory } = proxyActivities<typeof activities>({
  scheduleToCloseTimeout: "60 seconds",
  startToCloseTimeout: "30 seconds",
  retry: { maximumAttempts: 1 },
});
