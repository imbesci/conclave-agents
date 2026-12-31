import type { AnsweredRun } from "../state.ts";
import { requireHouseFigures } from "./house-figures.ts";
import { readAnswerText } from "./reading-answers.ts";
import { enforceStandingCorrections } from "./standing-corrections.ts";

const MAX_CHECK_CYCLES = 3;

export async function settleAnswer(answered: AnsweredRun) {
  const { outcome, followUps, stoppedEarly } = answered;
  while (!stoppedEarly()) {
    await answerFollowUps(answered);
    await requireHouseFigures(answered);
    await enforceStandingCorrections(answered);

    const morePending = await stopAcceptingUnlessPending(answered);
    if (!morePending || outcome.checkCycle >= MAX_CHECK_CYCLES) {
      followUps.accepting = false;
      break;
    }
    outcome.checkCycle += 1;
  }
}

async function answerFollowUps(answered: AnsweredRun) {
  const { outcome, pendingFollowUps, waitFor } = answered;
  while (hasFollowUpToAnswer(answered)) {
    const settled = await waitFor(pendingFollowUps.shift()!);
    if (!settled) return;
    if (settled.status !== "done" || (await readAnswerText(answered, settled)).trim().length > 0) {
      outcome.settled = settled;
    }
  }
}

function hasFollowUpToAnswer({ pendingFollowUps, stoppedEarly, outcome }: AnsweredRun): boolean {
  return pendingFollowUps.length > 0 && !stoppedEarly() && outcome.settled?.status === "done";
}

function stopAcceptingUnlessPending(answered: AnsweredRun): Promise<boolean> {
  return answered.inTurn(async () => {
    if (hasFollowUpToAnswer(answered)) return true;
    answered.followUps.accepting = false;
    return false;
  });
}
