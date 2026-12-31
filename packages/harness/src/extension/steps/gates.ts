import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { TaskStep } from "../../state/types.ts";
import { ApprovalDecided } from "../task-documents.ts";

export const APPROVAL_WAIT_MS = Number(process.env.CONCLAVE_APPROVAL_WAIT_MS ?? 3 * 24 * 60 * 60 * 1000);
export type GateCheckpoint = {
  startedAt?: string;
  approvalId?: string;
  decision?: string;
  slotAttempt?: number;
};
export type GatedExecute = ToolRegistration<object, JsonValue, GateCheckpoint>["execute"];
export type StepStatus = TaskStep["status"];
export const WAITING_FOR_SLOT = "Waiting for an available subagent slot";
export const WAITING_FOR_APPROVAL = "Waiting for approval decision";
export async function approvalDecision(
  api: {
    checkpoint: GateCheckpoint | undefined;
    readSignal: ToolExecutionApi<JsonValue, GateCheckpoint>["readSignal"];
  },
  context: Parameters<GatedExecute>[2],
): Promise<string | undefined> {
  const checkpoint = api.checkpoint;
  if (!checkpoint?.approvalId) return undefined;
  if (checkpoint.decision) return checkpoint.decision;
  const signal = await api.readSignal(ApprovalDecided, checkpoint.approvalId, context);
  return signal?.kind === "value" ? signal.value.status : signal?.kind;
}
