import type { Context } from "@earendil-works/chord/context";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import { ApprovalDecided } from "../extension/task-documents.ts";
import { QuestionSettled } from "../questions/tool.ts";
import type { CallWake } from "../state/types.ts";
import type { RunDeps, RunInput } from "./types.ts";
import { runLog } from "./log.ts";
import type { RunTimers, RunFlags } from "./state.ts";

export async function deliverWakes(input: RunInput, context: Context, harness: Harness) {
  const woken = new Set<string>();
  const wakeCall = async (w: CallWake) => {
    const id = `${w.kind}:${w.key}:${w.piTaskId}`;
    const piTaskId = Number(w.piTaskId) as TaskId;
    if (woken.has(id) || !Number.isSafeInteger(piTaskId)) return;
    if (w.kind === "approval")
      await harness.signal(piTaskId, ApprovalDecided, w.key, { status: w.status }, context);
    else await harness.signal(piTaskId, QuestionSettled, w.key, { settled: true }, context);
    woken.add(id);
  };
  for (const d of input.decisions ?? []) {
    await wakeCall({ kind: "approval", key: d.approvalId, piTaskId: d.piTaskId, status: d.status });
  }
  for (const a of input.answers ?? []) {
    await wakeCall({ kind: "question", key: a.questionId, piTaskId: a.piTaskId, status: "settled" });
  }
  return wakeCall;
}
export function watchWakes({
  input,
  deps,
  timers,
  run,
  wakeCall,
}: {
  input: RunInput;
  deps: RunDeps;
  timers: RunTimers;
  run: RunFlags;
  wakeCall: (w: CallWake) => Promise<void>;
}) {
  let readingWakes = false;
  timers.wakeTimer = setInterval(() => {
    if (readingWakes || run.runSettled) return;
    readingWakes = true;
    void deps.parks
      .wakes(input.workflowId)
      .then(async (list) => {
        for (const w of list) if (!run.runSettled) await wakeCall(w);
      })
      .catch((err) =>
        runLog.warn("could not read decisions during a run", { event: "run.wake_poll_failed", error: err }),
      )
      .finally(() => {
        readingWakes = false;
      });
  }, 1500);
}
