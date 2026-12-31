import type { AgentDefinition } from "@conclave/agent-defs";
import type { Context } from "@earendil-works/chord/context";
import { Harness, type Conversation, AssistantEntry } from "@earendil-works/pi-durable";
import type { TaskRecord } from "../../core/records/tasks.ts";
import { ConclaveSeen } from "../../extension/task-documents.ts";
import { answerText, jsonFromText } from "../answers.ts";
import type { NoticedOnTheWay, RunFlags, RunAnswer } from "../state.ts";
import type { StreamCoalescer } from "../stream/coalescer.ts";
import type { RunInput, RunDeps, TaskUsageSummary, RunOutcome } from "../types.ts";

export async function finishDone({
  input,
  context,
  task,
  resultSchema,
  coalescer,
  deps,
  def,
  noticed,
  harness,
  run,
  captureUsage,
  root,
  nextSeq,
  enqueueStream,
  outcome,
}: {
  input: RunInput;
  context: Context;
  task: TaskRecord;
  resultSchema: Record<string, unknown> | undefined;
  coalescer: StreamCoalescer;
  deps: RunDeps;
  def: AgentDefinition;
  noticed: NoticedOnTheWay;
  harness: Harness;
  run: RunFlags;
  captureUsage: (exceeded?: boolean) => Promise<TaskUsageSummary>;
  root: Conversation;
  nextSeq: () => number;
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
  if (outcome.settled?.status === "done" && outcome.settled.type === "input") {
    if (!deps.skipFinalTaskCheck || noticed.sawTaskStopped || noticed.sawInit409) {
      const latest = await deps.core.getTask(input.rootTaskId).catch(() => undefined);
      if (latest && latest.status === "cancelled") {
        return { kind: "cancelled", usage: await captureUsage(false) };
      }
    }
    const settledAnswer = outcome.settled.answer;
    const entry = await root.commit((tx) => tx.entry(AssistantEntry, settledAnswer), context);
    const seen = await harness.snapshot(ConclaveSeen, root.id, context);
    if (seen?.stopped && !outcome.keptArtifacts) {
      const reason = seen.stopped.replace(/\.$/, "");
      return {
        kind: "failed",
        reason: reason.charAt(0).toLowerCase() + reason.slice(1),
        usage: await captureUsage(false),
      };
    }
    const finalText = answerText(entry?.model?.[0]);
    clearTimeout(run.streamFlushTimer);
    run.streamFlushTimer = undefined;
    coalescer.cancelEphemeral(task.root_task_id);
    if (finalText) {
      enqueueStream({
        kind: "token",
        seq: nextSeq(),
        role: def.role,
        text: finalText,
        delta: finalText,
      });
    }
    await coalescer.drain();
    const result = resultSchema ? (seen?.result ?? jsonFromText(finalText)) : undefined;
    if (resultSchema && result === undefined) {
      return {
        kind: "failed",
        reason: "the agent finished without submitting a result",
        usage: await captureUsage(false),
      };
    }
    return {
      kind: "done",
      text: finalText,
      artifacts: outcome.keptArtifacts ?? [...(seen?.artifacts ?? [])],
      usage: await captureUsage(false),
      ...(resultSchema ? { result } : {}),
      ...(outcome.correctionWarnings?.length ? { correctionWarnings: outcome.correctionWarnings } : {}),
    };
  }
  return undefined;
}
