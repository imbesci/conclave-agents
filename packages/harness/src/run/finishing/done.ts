import type { AnsweredRun } from "../state.ts";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { ConclaveSeen } from "../../extension/task-documents.ts";
import { answerText, jsonFromText } from "../answer-text.ts";
import type { RunOutcome } from "../types.ts";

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
}: AnsweredRun): Promise<RunOutcome | undefined> {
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
