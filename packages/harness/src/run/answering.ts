import { settleSlots, SubagentSlots } from "../delegation/slots.ts";
import { createFigureCheck } from "./checks/house-figures.ts";
import { settleAnswer } from "./checks/settling.ts";
import type { UsageRecorder } from "./extension-setup.ts";
import { finishDone } from "./finishing/done.ts";
import { finishFailed } from "./finishing/failed.ts";
import { finishUnsettled } from "./finishing/unsettled.ts";
import { armAborts, watchTokenBudget } from "./limits.ts";
import { openRootConversation, type RootSetup, submitPrompt } from "./root-conversation.ts";
import type { AnsweredRun, OpenRun, RunAnswer, RunConversation, Submission } from "./state.ts";
import { createSteering } from "./steering/steering.ts";
import { watchSteers } from "./steering/watching.ts";
import { streamConversation } from "./stream/writer.ts";
import type { RunOutcome } from "./types.ts";
import { refuseWhenBudgetSpent, usageRecorderFor } from "./usage.ts";
import { createSubmissionWaiter } from "./waiting.ts";
import { deliverWakes, watchWakes } from "./wakes.ts";

export async function answerPrompt(
  openRun: OpenRun,
  setup: RootSetup & { recorder: UsageRecorder },
): Promise<RunOutcome> {
  const { input, context, deps, harness } = openRun;
  const overspent = await refuseWhenBudgetSpent(openRun);
  if (overspent) return overspent;
  const wakeCall = await deliverWakes(input, context, harness);
  const { root, outcome: refused } = await openRootConversation(openRun, setup);
  if (refused) return refused;
  setup.recorder.record = usageRecorderFor(context, root);

  const stream = await streamConversation({ ...openRun, root });
  const conversation: RunConversation = { ...openRun, root, ...stream };
  if (input.cancel || deps.signal?.aborted) {
    await root.abort(context, { background: true });
    return { kind: "cancelled" };
  }
  const submission = await submitPrompt(conversation);
  const answered = await waitForAnswer(conversation, submission, wakeCall);
  await settleAnswer(answered);
  return finish(answered);
}

async function waitForAnswer(
  conversation: RunConversation,
  submission: Submission,
  wakeCall: Awaited<ReturnType<typeof deliverWakes>>,
): Promise<AnsweredRun> {
  const { deps, harness, run } = conversation;
  const sendBack = createFigureCheck(conversation);
  const { pendingFollowUps, followUps, applySteer } = createSteering(conversation);
  await watchSteers({ ...conversation, applySteer });
  watchWakes({ ...conversation, wakeCall });
  armAborts(conversation);
  watchTokenBudget(conversation);

  const freeSlots = slotFreer(conversation);
  await freeSlots();
  harness.resume();

  const waitFor = createSubmissionWaiter({ ...conversation, freeSlots });
  const outcome: RunAnswer = { settled: await waitFor(submission), checkCycle: 0 };
  const stoppedEarly = () =>
    run.abortedBySignal || deps.signal?.aborted || run.abortedByBudget || run.abortedByTokenBudget;
  return { ...conversation, sendBack, pendingFollowUps, followUps, waitFor, outcome, stoppedEarly };
}

function slotFreer({ harness, context, root, maxSubagents }: RunConversation) {
  return async (): Promise<boolean> => {
    const slots = await harness.snapshot(SubagentSlots, context);
    if (!slots?.waiting.length) return false;
    return (await root.commit((tx) => settleSlots(tx, maxSubagents), context)) > 0;
  };
}

async function finish(answered: AnsweredRun): Promise<RunOutcome> {
  const { run, deps, captureUsage } = answered;
  run.runSettled = true;
  run.detachCommitObserver?.();
  run.detachCommitObserver = undefined;

  if (run.abortedBySignal || deps.signal?.aborted) {
    return { kind: "cancelled", usage: await captureUsage(false) };
  }
  if (run.abortedByBudget) {
    return {
      kind: "failed",
      reason: "task exceeded its wall-clock budget",
      usage: await captureUsage(false),
    };
  }
  return (await finishDone(answered)) ?? (await finishUnsettled(answered)) ?? (await finishFailed(answered));
}
