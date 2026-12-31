import { readAnswerText } from "./reading-answers.ts";
import type { RunConversation } from "../state.ts";
import type { AnsweredRun } from "../state.ts";
import { houseCorrection, isWholeAnswer } from "../../prompt-notes/house-calculators.ts";
import { oneLine } from "../context/one-line.ts";
import { runLog } from "../log.ts";
import type { Submission } from "../state.ts";
import { ConclaveSeen } from "../../extension/task-documents.ts";

export function createFigureCheck({ context, task, deps, run, root, enqueueStream }: RunConversation) {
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
export async function requireHouseFigures(answered: AnsweredRun) {
  if (!needsHouseFigures(answered)) return;
  const { context, deps, harness, run, root, sendBack, waitFor, outcome, stoppedEarly } = answered;
  const first = outcome.settled;
  const seen = () => harness.snapshot(ConclaveSeen, root.id, context);

  const firstText = await readAnswerText(answered, first);
  const firstArtifacts = [...((await seen())?.artifacts ?? [])];
  const correction = await sendBack(firstText);
  const second = correction ? await waitFor(correction) : first;
  const better =
    second?.status === "done" &&
    second.type === "input" &&
    !stoppedEarly() &&
    !(correction && (await seen())?.stopped) &&
    (!correction || isWholeAnswer(await readAnswerText(answered, second), firstText));
  if (better || (!second && !stoppedEarly())) {
    outcome.settled = second;
  } else if (!run.abortedBySignal && !deps.signal?.aborted) {
    outcome.keptArtifacts = firstArtifacts;
    run.abortedByBudget = false;
    run.abortedByTokenBudget = false;
  }
}

function needsHouseFigures(answered: AnsweredRun): boolean {
  const { outcome, resultSchema, task, stoppedEarly, noticed, taskCalculators } = answered;
  return (
    outcome.checkCycle === 0 &&
    outcome.settled?.status === "done" &&
    outcome.settled.type === "input" &&
    !resultSchema &&
    !task.parent_task_id &&
    !stoppedEarly() &&
    (noticed.calculatorsFailed || taskCalculators.some((c) => c.required_for?.length))
  );
}
