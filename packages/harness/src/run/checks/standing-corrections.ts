import {
  buildCorrectionRetryPrompt,
  checkStandingCorrections,
  type CorrectionViolation,
  type StandingCorrectionItem,
} from "../../memory/standing-corrections.ts";
import { isWholeAnswer } from "../../prompt-notes/house-calculators.ts";
import { resolveTitleModel } from "../../session-title/model.ts";
import type { AnsweredRun, Settled } from "../state.ts";
import { readAnswerText } from "./reading-answers.ts";

export async function enforceStandingCorrections(answered: AnsweredRun) {
  const { outcome, stoppedEarly } = answered;
  outcome.correctionWarnings = undefined;
  if (!isPersonalAnswer(answered) || stoppedEarly()) return;

  const corrections = await correctionsInForce(answered);
  if (!corrections.length) return;

  const judge = correctionJudge(answered);
  const firstText = await readAnswerText(answered, outcome.settled);
  const first = await checkStandingCorrections(corrections, firstText, judge);
  if (!first.violated) return;

  const retried = await askForCorrection(answered, first.violations, corrections);
  if (retried?.status !== "done" || retried.type !== "input" || stoppedEarly()) {
    outcome.correctionWarnings = first.violations;
    return;
  }
  const secondText = await readAnswerText(answered, retried);
  const second = await checkStandingCorrections(corrections, secondText, judge);
  if (!isWholeAnswer(secondText, firstText)) {
    outcome.correctionWarnings = first.violations;
    return;
  }
  outcome.settled = retried;
  if (second.violated) outcome.correctionWarnings = second.violations;
}

function isPersonalAnswer({ outcome, resultSchema, task, isBackground }: AnsweredRun): boolean {
  return (
    outcome.settled?.status === "done" &&
    outcome.settled.type === "input" &&
    !resultSchema &&
    !task.parent_task_id &&
    !isBackground
  );
}

async function correctionsInForce({ deps, task, standingCorrectionsItems }: AnsweredRun) {
  const live = await deps.core
    .listTaskCorrections?.(task.task_id)
    .then((r): StandingCorrectionItem[] => r.corrections)
    .catch(() => undefined);
  return live ?? standingCorrectionsItems;
}

function correctionJudge(answered: AnsweredRun) {
  const { effectiveProvider, activeModels, rtCfg, precheckedRootModel, stopping } = answered;
  if (effectiveProvider === "conclave-scripted") return undefined;
  const model = resolveTitleModel(activeModels, effectiveProvider, rtCfg, precheckedRootModel.modelId);
  return model ? { models: activeModels.models, model, signal: stopping.signal } : undefined;
}

async function askForCorrection(
  { root, context, task, run, outcome, enqueueStream, waitFor }: AnsweredRun,
  violations: CorrectionViolation[],
  corrections: StandingCorrectionItem[],
): Promise<Settled | undefined> {
  const requestId = `conclave:${task.task_id}:standing-corrections:${outcome.checkCycle}`;
  const alreadySent = await root
    .commit((tx) => tx.submissionByRequest(root.id, requestId), context)
    .catch(() => undefined);
  if (alreadySent) return undefined;

  clearTimeout(run.streamFlushTimer);
  enqueueStream({ kind: "clear" });
  const content = buildCorrectionRetryPrompt(violations, corrections);
  const retry = await root.submit({ type: "input", content, requestId }, context).catch(() => undefined);
  return retry ? waitFor(retry) : undefined;
}
