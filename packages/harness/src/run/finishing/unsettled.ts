import type { AnsweredRun } from "../state.ts";
import { ApprovalDecided } from "../../extension/task-documents.ts";
import { QuestionSettled } from "../../questions/tool.ts";
import type { RunOutcome } from "../types.ts";
import { tokenBudgetReason, countedTokens } from "../usage.ts";

export async function finishUnsettled({
  context,
  coalescer,
  tokenBudget,
  harness,
  run,
  captureUsage,
  root,
  enqueueStream,
  outcome,
}: AnsweredRun): Promise<RunOutcome | undefined> {
  if (run.abortedByTokenBudget && tokenBudget !== null) {
    return {
      kind: "failed",
      reason: tokenBudgetReason(tokenBudget),
      usage: await captureUsage(true),
    };
  }
  if (!outcome.settled) {
    if (tokenBudget !== null) {
      try {
        const currentUsage = await harness.usage(context);
        if (countedTokens(currentUsage) >= tokenBudget) {
          await root.abort(context, { background: true }).catch(() => undefined);
          return {
            kind: "failed",
            reason: tokenBudgetReason(tokenBudget),
            usage: await captureUsage(true),
          };
        }
      } catch {}
    }
    const inspected = await harness.inspect(context);
    const waitingOn = (signal: string) =>
      inspected.tasks.filter(
        ({ record: { state } }) =>
          state.status === "sleeping" && state.signals?.some((s) => s.signal === signal),
      ).length;
    clearTimeout(run.streamFlushTimer);
    run.streamFlushTimer = undefined;
    enqueueStream({ kind: "clear" });
    await coalescer.drain();
    return {
      kind: "asleep",
      wakeAt: harness.wake().at,
      pendingApprovals: waitingOn(ApprovalDecided.name),
      pendingQuestions: waitingOn(QuestionSettled.name),
    };
  }
  return undefined;
}
