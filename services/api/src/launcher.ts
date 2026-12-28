/**
 * Starts the runs core has queued for features (review grids, monitors, checks) and for questions asked in Slack or
 * Teams, and wakes runs whose approval was decided there or whose question was answered. Core creates each task and
 * enforces the limits; this only turns claimed launches into workflows. Every API replica may run it: claims are locked in
 * core, and Temporal refuses a second workflow for the same task.
 */
import { isGrpcServiceError, WorkflowExecutionAlreadyStartedError, type Client } from "@temporalio/client";
import {
  type CoreClient,
  CoreHttpError,
  isEnabledModel,
  isValidThinkingLevel,
  type LaunchSpec,
  type ParkStore,
  piTaskOf,
} from "@conclave/harness";

import { answered, decide, startTask } from "@conclave/worker";

const IDLE_MS = 1_500;
const BATCH = 4;
const INVALID_ARGUMENT = 3; // gRPC

export async function launchOnce(core: CoreClient, temporal: Client, queued = true): Promise<number> {
  const claimed = await core.claimLaunches(BATCH, queued);
  if (claimed.some((run) => run.model_id)) {
    // An admin may have turned a model off, or changed provider, after a workflow was saved with it. Its runs go on with
    // the default model: nobody is there to pick another.
    const rtCfg = await core.runtimeConfig().catch(() => undefined);
    for (const run of claimed) {
      // When the list can't be read, the run keeps its model.
      if (!rtCfg || !run.model_id || isEnabledModel(run.model_id, rtCfg)) continue;
      console.warn(`launcher: ${run.model_id} isn't enabled; ${run.launch_id} runs on the default model`);
      run.model_id = undefined;
    }
  }
  await Promise.all(claimed.map((run) => start(core, temporal, run)));
  return claimed.length;
}

/** Whether Temporal turned down this very run (its input is too large, say), rather than not being there to take it. */
function refused(err: unknown): boolean {
  const cause = err instanceof Error && err.cause ? err.cause : err;
  return isGrpcServiceError(cause) && cause.code === INVALID_ARGUMENT;
}

/** Runs are left in core's queue while Temporal is away: claiming one creates its task. */
async function reachable(temporal: Client): Promise<boolean> {
  try {
    await temporal.withDeadline(Date.now() + 5_000, () => temporal.workflowService.getSystemInfo({}));
    return true;
  } catch (err) {
    console.warn("launcher: Temporal can't be reached; queued runs wait:", err instanceof Error ? err.message : err);
    return false;
  }
}

async function start(core: CoreClient, temporal: Client, run: LaunchSpec): Promise<void> {
  const thinking = run.thinking_level ?? undefined;
  try {
    await startTask(temporal, run.task_id, run.prompt, {
      ...(run.model_id ? { modelId: run.model_id } : {}),
      ...(thinking && isValidThinkingLevel(thinking) ? { thinkingLevel: thinking } : {}),
      ...(typeof run.budget_ms === "number" && run.budget_ms > 0 ? { budgetMs: run.budget_ms } : {}),
    });
  } catch (err) {
    if (!(err instanceof WorkflowExecutionAlreadyStartedError)) {
      await core.launchFailed(run.launch_id, String(err), refused(err)).catch(() => undefined);
      return;
    }
  }
  // If this is lost, core hands the launch out again and Temporal recognises the workflow.
  await core.launchStarted(run.launch_id).catch(() => undefined);
}

/** Tell every call waiting on this approval how core says it was decided. Returns the workflows told. */
export async function routeDecision(
  core: CoreClient,
  temporal: Client,
  parks: ParkStore,
  approvalId: string,
): Promise<string[] | "pending"> {
  const approval = await core.getApproval(approvalId);
  if (approval.status === "pending") return "pending";
  const parked = await parks.lookupAll(approvalId);
  for (const park of parked) {
    await decide(temporal, park.workflowId, { approvalId, piTaskId: park.piTaskId, status: approval.status });
  }
  return parked.map((p) => p.workflowId);
}

/** A wake that finds nobody waiting yet stays with core, which hands it out again for a few minutes. */
export async function wakeOnce(core: CoreClient, temporal: Client, parks: ParkStore): Promise<number> {
  let woken = 0;
  for (const id of await core.claimApprovalWakes()) {
    try {
      const told = await routeDecision(core, temporal, parks, id);
      if (told === "pending" || !told.length) continue;
      await core.approvalWakeDone(id);
      woken += 1;
    } catch (err) {
      console.warn(`launcher: could not wake the run waiting on ${id}:`, err instanceof Error ? err.message : err);
    }
  }
  return woken;
}

/**
 * Tell each run whose question core has settled. Core keeps handing a question out until this confirms it, or the run is
 * over, so an answer given while this service or Temporal was away still arrives. Hearing it twice does no harm.
 */
export async function wakeAnswered(core: CoreClient, temporal: Client): Promise<number> {
  let woken = 0;
  for (const w of await core.claimQuestionWakes()) {
    try {
      await answered(temporal, w.workflow_id, { questionId: w.question_id, piTaskId: piTaskOf(w.call_id) });
      await core.questionWakeDone(w.question_id);
      woken += 1;
    } catch (err) {
      console.warn(`launcher: could not wake the run that asked ${w.question_id}:`, err instanceof Error ? err.message : err);
    }
  }
  return woken;
}

/** Keep claiming until stopped. Errors (core restarting, Temporal away) wait and try again. */
export function runLauncher(core: CoreClient, temporal: Client, parks: ParkStore): () => void {
  let stopped = false;
  /** The core before this one has no questions; there is no need to say so every other second. */
  let noQuestions = false;
  void (async () => {
    while (!stopped) {
      let started = 0;
      try {
        started = await launchOnce(core, temporal, await reachable(temporal));
      } catch (err) {
        console.warn("launcher: could not claim background runs:", err instanceof Error ? err.message : err);
      }
      try {
        await wakeOnce(core, temporal, parks);
      } catch (err) {
        console.warn("launcher: could not claim decided approvals:", err instanceof Error ? err.message : err);
      }
      try {
        await wakeAnswered(core, temporal);
        noQuestions = false;
      } catch (err) {
        const missing = err instanceof CoreHttpError && err.status === 404;
        if (!missing || !noQuestions) {
          console.warn("launcher: could not claim answered questions:", err instanceof Error ? err.message : err);
        }
        noQuestions = missing;
      }
      if (started < BATCH) await new Promise((r) => setTimeout(r, IDLE_MS));
    }
  })();
  return () => {
    stopped = true;
  };
}
