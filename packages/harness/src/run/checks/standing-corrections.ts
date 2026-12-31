import type { Context } from "@earendil-works/chord/context";
import { type ModelRef, type Conversation, AssistantEntry } from "@earendil-works/pi-durable";
import type { CoreClient } from "../../core/client/client.ts";
import type { TaskRecord } from "../../core/records/tasks.ts";
import { isWholeAnswer } from "../../prompt-notes/house-calculators.ts";
import {
  type StandingCorrectionItem,
  checkStandingCorrections,
  buildCorrectionRetryPrompt,
} from "../../memory/standing-corrections.ts";
import type { ConclaveModels } from "../../models/types.ts";
import { resolveTitleModel } from "../../session-title/model.ts";
import { answerText } from "../answers.ts";
import type { RunFlags, Submission, Settled, RunAnswer } from "../state.ts";
import type { RunDeps } from "../types.ts";

export async function enforceStandingCorrections({
  context,
  task,
  isBackground,
  resultSchema,
  deps,
  rtCfg,
  activeModels,
  effectiveProvider,
  standingCorrectionsItems,
  precheckedRootModel,
  stopping,
  run,
  root,
  enqueueStream,
  waitFor,
  outcome,
  stoppedEarly,
}: {
  context: Context;
  task: TaskRecord;
  isBackground: boolean;
  resultSchema: Record<string, unknown> | undefined;
  deps: RunDeps;
  rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
  activeModels: ConclaveModels;
  effectiveProvider: string;
  standingCorrectionsItems: StandingCorrectionItem[];
  precheckedRootModel: ModelRef;
  stopping: AbortController;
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
  waitFor: (sent: Submission) => Promise<Settled | undefined>;
  outcome: RunAnswer;
  stoppedEarly: () => boolean;
}) {
  outcome.correctionWarnings = undefined;
  if (
    outcome.settled?.status === "done" &&
    outcome.settled.type === "input" &&
    !resultSchema &&
    !task.parent_task_id &&
    !isBackground &&
    !stoppedEarly()
  ) {
    const liveCorrections: StandingCorrectionItem[] =
      (await deps.core
        .listTaskCorrections?.(task.task_id)
        .then((r) => r.corrections)
        .catch(() => undefined)) ?? standingCorrectionsItems;
    if (liveCorrections.length > 0) {
      const answerOf = async (s: NonNullable<typeof outcome.settled>) =>
        s.status === "done" && s.type === "input" && s.answer !== undefined
          ? answerText((await root.commit((tx) => tx.entry(AssistantEntry, s.answer), context))?.model?.[0])
          : "";
      const judgeModel =
        effectiveProvider !== "conclave-scripted"
          ? resolveTitleModel(activeModels, effectiveProvider, rtCfg, precheckedRootModel.modelId)
          : undefined;
      const judgeOpts = judgeModel
        ? { models: activeModels.models, model: judgeModel, signal: stopping.signal }
        : undefined;
      const firstText = await answerOf(outcome.settled);
      const check1 = await checkStandingCorrections(liveCorrections, firstText, judgeOpts);
      if (check1.violated) {
        const corrReqId = `conclave:${task.task_id}:standing-corrections:${outcome.checkCycle}`;
        const alreadySent = await root
          .commit((tx) => tx.submissionByRequest(root.id, corrReqId), context)
          .catch(() => undefined);
        if (!alreadySent) {
          clearTimeout(run.streamFlushTimer);
          enqueueStream({ kind: "clear" });
          const retrySub = await root
            .submit(
              {
                type: "input",
                content: buildCorrectionRetryPrompt(check1.violations, liveCorrections),
                requestId: corrReqId,
              },
              context,
            )
            .catch(() => undefined);
          const retried = retrySub ? await waitFor(retrySub) : undefined;
          if (retried?.status === "done" && retried.type === "input" && !stoppedEarly()) {
            const secondText = await answerOf(retried);
            const check2 = await checkStandingCorrections(liveCorrections, secondText, judgeOpts);
            if (isWholeAnswer(secondText, firstText)) {
              outcome.settled = retried;
              if (check2.violated) outcome.correctionWarnings = check2.violations;
            } else {
              outcome.correctionWarnings = check1.violations;
            }
          } else {
            outcome.correctionWarnings = check1.violations;
          }
        } else {
          outcome.correctionWarnings = check1.violations;
        }
      }
    }
  }
}
