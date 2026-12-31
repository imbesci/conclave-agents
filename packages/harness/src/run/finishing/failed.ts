import type { Context } from "@earendil-works/chord/context";
import { type ModelRef, Harness, type Conversation, AgentDoc } from "@earendil-works/pi-durable";
import type { RunAnswer } from "../state.ts";
import type { TaskUsageSummary, RunOutcome } from "../types.ts";

export async function finishFailed({
  context,
  explainFailure,
  harness,
  captureUsage,
  rootModel,
  root,
  outcome,
}: {
  context: Context;
  explainFailure: (reason: string, detail: unknown, ref: ModelRef | undefined) => string;
  harness: Harness;
  captureUsage: (exceeded?: boolean) => Promise<TaskUsageSummary>;
  rootModel: ModelRef;
  root: Conversation;
  outcome: RunAnswer;
}): Promise<RunOutcome> {
  const { reason = outcome.settled!.status, detail } = outcome.settled as {
    reason?: string;
    detail?: unknown;
  };
  const ran = (await harness.snapshot(AgentDoc, root.id, context).catch(() => undefined))?.model ?? rootModel;
  return {
    kind: "failed",
    reason: explainFailure(reason, detail, ran),
    usage: await captureUsage(false),
  };
}
