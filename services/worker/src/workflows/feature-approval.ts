import { defineSignal, defineQuery } from "@temporalio/workflow";
import {
  getFeatureRequest,
  notifyFeatureStage,
  applyFeatureRequest,
  expireFeatureRequest,
  revertFeatureRequest,
} from "./activities.ts";
import { type StagedApprovalBaseState, runStagedApproval } from "./staged-approval.ts";

export type FeatureApprovalInput = {
  requestId: string;
  reminderMs?: number;
  ttlMs?: number;
};

export type FeatureApprovalState = StagedApprovalBaseState;

export const featureDecisionSignal = defineSignal<[{ decidedBy?: string }]>("featureDecision");
export const cancelFeatureRequest = defineSignal("cancelFeatureRequest");
export const featureApprovalState = defineQuery<FeatureApprovalState>("featureApprovalState");

export async function featureChangeApproval(input: FeatureApprovalInput): Promise<FeatureApprovalState> {
  return runStagedApproval({
    ...input,
    decisionSignal: featureDecisionSignal,
    cancelSignal: cancelFeatureRequest,
    stateQuery: featureApprovalState,
    fetch: getFeatureRequest,
    notify: notifyFeatureStage,
    apply: applyFeatureRequest,
    expire: expireFeatureRequest,
    revert: revertFeatureRequest,
  });
}
