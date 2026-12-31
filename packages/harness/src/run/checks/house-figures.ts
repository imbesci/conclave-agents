import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, Harness, type Conversation } from "@earendil-works/pi-durable";
import type { TaskRecord } from "../../core/records/tasks.ts";
import type { TaskCalculatorCatalogItem } from "../../core/records/calculators.ts";
import { houseCorrection, isWholeAnswer } from "../../prompt-notes/house-calculators.ts";
import { oneLine } from "../context/one-line.ts";
import { runLog } from "../log.ts";
import type { NoticedOnTheWay, RunAnswer, RunFlags, Settled, Submission } from "../state.ts";
import type { RunDeps } from "../types.ts";
import { ConclaveSeen } from "../../extension/task-documents.ts";
import { answerText } from "../answers.ts";

export function createFigureCheck({
  context,
  task,
  deps,
  run,
  root,
  enqueueStream,
}: {
  context: Context;
  task: TaskRecord;
  deps: RunDeps;
  run: RunFlags;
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
}) {
  const sendBack = async (draft: string): Promise<Submission | undefined> => {
    const requestId = `conclave:${task.task_id}:house-calculator`;
    const sent = await root
      .commit((tx) => tx.submissionByRequest(root.id, requestId), context)
      .catch(() => undefined);
    let content = "";
    if (!sent) {
      const missing = await deps.core.checkHouseFigures(task.task_id, draft).catch((err) => {
        runLog.warn("could not check the answer's required figures", {
          event: "harness.house_figures_failed",
          fields: { task_id: task.task_id },
          error: err,
        });
        return [];
      });
      if (!missing.length) return undefined;
      content = houseCorrection(missing, oneLine);
      clearTimeout(run.streamFlushTimer);
      enqueueStream({ kind: "clear" });
    }
    return root.submit({ type: "input", content, requestId }, context).catch((err) => {
      runLog.warn("could not send the answer back", {
        event: "harness.house_resubmit_failed",
        fields: { task_id: task.task_id },
        error: err,
      });
      return undefined;
    });
  };
  return sendBack;
}
export async function requireHouseFigures({
  context,
  task,
  resultSchema,
  deps,
  noticed,
  taskCalculators,
  harness,
  run,
  root,
  sendBack,
  waitFor,
  outcome,
  stoppedEarly,
}: {
  context: Context;
  task: TaskRecord;
  resultSchema: Record<string, unknown> | undefined;
  deps: RunDeps;
  noticed: NoticedOnTheWay;
  taskCalculators: TaskCalculatorCatalogItem[];
  harness: Harness;
  run: RunFlags;
  root: Conversation;
  sendBack: (draft: string) => Promise<Submission | undefined>;
  waitFor: (sent: Submission) => Promise<Settled | undefined>;
  outcome: RunAnswer;
  stoppedEarly: () => boolean;
}) {
  if (
    outcome.checkCycle === 0 &&
    outcome.settled?.status === "done" &&
    outcome.settled.type === "input" &&
    !resultSchema &&
    !task.parent_task_id &&
    !stoppedEarly() &&
    (noticed.calculatorsFailed || taskCalculators.some((c) => c.required_for?.length))
  ) {
    const first = outcome.settled;
    const answerOf = async (s: typeof first) =>
      answerText((await root.commit((tx) => tx.entry(AssistantEntry, s.answer), context))?.model?.[0]);
    const firstText = await answerOf(first);
    const firstArtifacts = [...((await harness.snapshot(ConclaveSeen, root.id, context))?.artifacts ?? [])];
    const correction = await sendBack(firstText);
    const second = correction ? await waitFor(correction) : first;
    const better =
      second?.status === "done" &&
      second.type === "input" &&
      !stoppedEarly() &&
      !(correction && (await harness.snapshot(ConclaveSeen, root.id, context))?.stopped) &&
      (!correction || isWholeAnswer(await answerOf(second), firstText));
    if (better || (!second && !stoppedEarly())) outcome.settled = second;
    else if (!run.abortedBySignal && !deps.signal?.aborted) {
      outcome.keptArtifacts = firstArtifacts;
      run.abortedByBudget = false;
      run.abortedByTokenBudget = false;
    }
  }
}
