import { defineSignal, defineQuery } from "@temporalio/workflow";
import {
  getCalculatorPromotion,
  notifyCalculatorPromotionStage,
  applyCalculatorPromotion,
  expireCalculatorPromotion,
} from "./activities.ts";
import { runStagedApproval } from "./staged-approval.ts";

export type CalculatorPromotionInput = {
  requestId: string;
  reminderMs?: number;
  ttlMs?: number;
};

export type CalculatorPromotionState = {
  requestId: string;
  phase: "pending" | "applied" | "declined" | "expired" | "cancelled";
  currentStage: number;
  remindersSent: number;
};

export const calculatorPromotionDecisionSignal = defineSignal<[{ decidedBy?: string }]>(
  "calculatorPromotionDecision",
);
export const cancelCalculatorPromotionSignal = defineSignal("cancelCalculatorPromotion");
export const calculatorPromotionState = defineQuery<CalculatorPromotionState>("calculatorPromotionState");

export async function calculatorPromotionApproval(
  input: CalculatorPromotionInput,
): Promise<CalculatorPromotionState> {
  return (await runStagedApproval({
    ...input,
    decisionSignal: calculatorPromotionDecisionSignal,
    cancelSignal: cancelCalculatorPromotionSignal,
    stateQuery: calculatorPromotionState,
    fetch: getCalculatorPromotion,
    notify: notifyCalculatorPromotionStage,
    apply: applyCalculatorPromotion,
    expire: expireCalculatorPromotion,
    reverifyCancel: true,
  })) as CalculatorPromotionState;
}
