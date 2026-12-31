import type { Context } from "@earendil-works/chord/context";
import type { Harness, Conversation } from "@earendil-works/pi-durable";
import { ApprovalDecided } from "../../extension/task-documents.ts";
import { QuestionSettled } from "../../questions/tool.ts";
import type { RunFlags, RunAnswer } from "../state.ts";
import type { StreamCoalescer } from "../stream/coalescer.ts";
import type { TaskUsageSummary, RunOutcome } from "../types.ts";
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
}: {
  context: Context;
  coalescer: StreamCoalescer;
  tokenBudget: number | null;
  harness: Harness;
  run: RunFlags;
  captureUsage: (exceeded?: boolean) => Promise<TaskUsageSummary>;
  root: Conversation;
  enqueueStream: (
    ev: Parameters<
      NonNullable<
        (
          taskId: string,
          event: {
            kind: "token" | "thinking" | "writing" | "activity" | "steer" | "clear";
            seq?: number;
            role?: string;
            child_task_id?: string;
            title?: string;
            started_at?: string;
            ended_at?: string;
            text?: string;
            delta?: string;
            thinking?: string;
            reset?: boolean;
            step_id?: string;
            tool?: string;
            label?: string;
            status?: string;
            args_preview?: string;
            detail?: string;
            error?: string;
            steer_id?: string;
            author?: string;
            applied?: boolean;
            mode?: "steer" | "follow_up";
            lines?: number;
            chars?: number;
            preview?: string;
          },
        ) => Promise<void>
      >
    >[1],
  ) => void;
  outcome: RunAnswer;
}): Promise<RunOutcome | undefined> {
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
