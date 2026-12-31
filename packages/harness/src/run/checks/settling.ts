import type { Context } from "@earendil-works/chord/context";
import { type ModelRef, Harness, type Conversation, AssistantEntry } from "@earendil-works/pi-durable";
import type { RuntimeConfigSnapshot } from "../../core/settings.ts";
import type { TaskRecord } from "../../core/records/tasks.ts";
import type { TaskCalculatorCatalogItem } from "../../core/records/calculators.ts";
import type { StandingCorrectionItem } from "../../memory/standing-corrections.ts";
import type { ConclaveModels } from "../../models/types.ts";
import { answerText } from "../answers.ts";
import type { NoticedOnTheWay, RunFlags, Submission, FollowUps, Settled, RunAnswer } from "../state.ts";
import type { RunDeps } from "../types.ts";
import { requireHouseFigures } from "./house-figures.ts";
import { enforceStandingCorrections } from "./standing-corrections.ts";

export async function settleAnswer({
  context,
  task,
  isBackground,
  resultSchema,
  deps,
  noticed,
  rtCfg,
  activeModels,
  effectiveProvider,
  taskCalculators,
  standingCorrectionsItems,
  precheckedRootModel,
  stopping,
  inTurn,
  harness,
  run,
  root,
  enqueueStream,
  sendBack,
  pendingFollowUps,
  followUps,
  waitFor,
  outcome,
  stoppedEarly,
}: {
  context: Context;
  task: TaskRecord;
  isBackground: boolean;
  resultSchema: Record<string, unknown> | undefined;
  deps: RunDeps;
  noticed: NoticedOnTheWay;
  rtCfg: RuntimeConfigSnapshot | undefined;
  activeModels: ConclaveModels;
  effectiveProvider: string;
  taskCalculators: TaskCalculatorCatalogItem[];
  standingCorrectionsItems: StandingCorrectionItem[];
  precheckedRootModel: ModelRef;
  stopping: AbortController;
  inTurn: <T>(work: () => Promise<T>) => Promise<T>;
  harness: Harness;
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
  sendBack: (draft: string) => Promise<Submission | undefined>;
  pendingFollowUps: Submission[];
  followUps: FollowUps;
  waitFor: (sent: Submission) => Promise<Settled | undefined>;
  outcome: RunAnswer;
  stoppedEarly: () => boolean;
}) {
  const readSettledText = async (s: NonNullable<typeof outcome.settled> | undefined): Promise<string> => {
    if (!s || s.status !== "done" || s.type !== "input" || s.answer === undefined) return "";
    const ans = s.answer;
    return answerText((await root.commit((tx) => tx.entry(AssistantEntry, ans), context))?.model?.[0]);
  };
  const drainFollowUps = async (): Promise<boolean> => {
    let ranAny = false;
    while (pendingFollowUps.length > 0 && !stoppedEarly() && outcome.settled?.status === "done") {
      const nextFollowUp = pendingFollowUps.shift()!;
      const nextSettled = await waitFor(nextFollowUp);
      if (nextSettled) {
        if (nextSettled.status !== "done" || (await readSettledText(nextSettled)).trim().length > 0) {
          outcome.settled = nextSettled;
        }
        ranAny = true;
      } else {
        break;
      }
    }
    return ranAny;
  };

  while (!stoppedEarly()) {
    await drainFollowUps();

    await requireHouseFigures({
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
    });

    await enforceStandingCorrections({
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
    });

    const morePending = await inTurn(async () => {
      if (pendingFollowUps.length > 0 && !stoppedEarly() && outcome.settled?.status === "done") {
        return true;
      }
      followUps.accepting = false;
      return false;
    });
    if (!morePending || outcome.checkCycle >= 3) {
      followUps.accepting = false;
      break;
    }
    outcome.checkCycle += 1;
  }
}
