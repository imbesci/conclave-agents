import { AgentDoc } from "@earendil-works/pi-durable";
import type { AnsweredRun } from "../state.ts";
import type { RunOutcome } from "../types.ts";

export async function finishFailed({
  context,
  explainFailure,
  harness,
  captureUsage,
  precheckedRootModel,
  root,
  outcome,
}: AnsweredRun): Promise<RunOutcome> {
  const { reason = outcome.settled!.status, detail } = outcome.settled as {
    reason?: string;
    detail?: unknown;
  };
  const ran =
    (await harness.snapshot(AgentDoc, root.id, context).catch(() => undefined))?.model ?? precheckedRootModel;
  return {
    kind: "failed",
    reason: explainFailure(reason, detail, ran),
    usage: await captureUsage(false),
  };
}
