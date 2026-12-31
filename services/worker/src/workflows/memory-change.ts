import { defineSignal, defineQuery } from "@temporalio/workflow";
import {
  getMemoryChangeRequest,
  notifyMemoryChangeStage,
  applyMemoryChangeRequest,
  expireMemoryChangeRequest,
} from "./activities.ts";
import { runStagedApproval } from "./staged-approval.ts";

export type MemoryChangeApprovalInput = {
  requestId: string;
  reminderMs?: number;
  ttlMs?: number;
};

export type MemoryChangeApprovalState = {
  requestId: string;
  phase: "pending" | "applied" | "declined" | "expired" | "cancelled";
  currentStage: number;
  remindersSent: number;
};

export const memoryChangeDecisionSignal = defineSignal<[{ decidedBy?: string }]>("memoryChangeDecision");
export const cancelMemoryChangeSignal = defineSignal("cancelMemoryChange");
export const memoryChangeState = defineQuery<MemoryChangeApprovalState>("memoryChangeState");

export async function memoryChangeApproval(
  input: MemoryChangeApprovalInput,
): Promise<MemoryChangeApprovalState> {
  return (await runStagedApproval({
    ...input,
    decisionSignal: memoryChangeDecisionSignal,
    cancelSignal: cancelMemoryChangeSignal,
    stateQuery: memoryChangeState,
    fetch: getMemoryChangeRequest,
    notify: notifyMemoryChangeStage,
    apply: applyMemoryChangeRequest,
    expire: expireMemoryChangeRequest,
    reverifyCancel: true,
  })) as MemoryChangeApprovalState;
}
