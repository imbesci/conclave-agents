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
  createLogger,
  isEnabledModel,
  isValidThinkingLevel,
  type LaunchSpec,
  type CallWake,
  type ParkStore,
  piTaskOf,
  startSpan,
  suppressTracing,
} from "@conclave/harness";

import { answered, decide, startTask } from "@conclave/worker";

const log = createLogger("conclave.agents.launcher");

const ACTIVE_IDLE_MS = 250;
const MIN_IDLE_MS = 500;
const MAX_IDLE_MS = 1_500;
const HEALTH_CACHE_MS = 2_500;
const BATCH = (() => {
  const raw = Number(process.env.CONCLAVE_LAUNCHER_BATCH ?? 16);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 16;
})();
const INVALID_ARGUMENT = 3; // gRPC

export async function launchOnce(
  core: CoreClient,
  temporal: Client,
  queued = true,
  onTemporalFailure?: () => void,
): Promise<number> {
  const claimed = await suppressTracing(() => core.claimLaunches(BATCH, queued));
  if (claimed.some((run) => run.model_id)) {
    // An admin may have turned a model off, or changed provider, after a workflow was saved with it. Its runs go on with
    // the default model: nobody is there to pick another.
    const rtCfg = await core.runtimeConfig().catch(() => undefined);
    for (const run of claimed) {
      // When the list can't be read, the run keeps its model.
      if (!rtCfg || !run.model_id || isEnabledModel(run.model_id, rtCfg)) continue;
      log.warn(`${run.model_id} isn't enabled; ${run.launch_id} runs on default model`, {
        event: "launcher.model_fallback",
        fields: { launch_id: run.launch_id, task_id: run.task_id },
      });
      run.model_id = undefined;
    }
  }
  await Promise.all(claimed.map((run) => start(core, temporal, run, onTemporalFailure)));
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
    log.warn("Temporal can't be reached; queued runs wait", { event: "launcher.temporal_unreachable", error: err });
    return false;
  }
}

async function start(
  core: CoreClient,
  temporal: Client,
  run: LaunchSpec,
  onTemporalFailure?: () => void,
): Promise<void> {
  const parentCarrier = run.traceparent ? { traceparent: run.traceparent } : undefined;
  return startSpan(
    "launcher.start_task",
    {
      parentCarrier,
      domain: { task_id: run.task_id, root_task_id: run.task_id, launch_id: run.launch_id },
      attributes: { "conclave.task_id": run.task_id, "conclave.launch_id": run.launch_id },
    },
    async () => {
      const thinking = run.thinking_level ?? undefined;
      try {
        await startTask(temporal, run.task_id, run.prompt, {
          ...(run.model_id ? { modelId: run.model_id } : {}),
          ...(thinking && isValidThinkingLevel(thinking) ? { thinkingLevel: thinking } : {}),
          ...(typeof run.budget_ms === "number" && run.budget_ms > 0 ? { budgetMs: run.budget_ms } : {}),
        });
      } catch (err) {
        if (!(err instanceof WorkflowExecutionAlreadyStartedError)) {
          const isRefused = refused(err);
          if (!isRefused) onTemporalFailure?.();
          await core.launchFailed(run.launch_id, String(err), isRefused).catch(() => undefined);
          return;
        }
      }
      // If this is lost, core hands the launch out again and Temporal recognises the workflow.
      await core.launchStarted(run.launch_id).catch(() => undefined);
    },
  );
}

/** For a run at work now. The Temporal signal wakes one that sleeps, and still arrives in the end if this fails. */
async function leaveWake(parks: ParkStore, workflowId: string, wake: CallWake): Promise<void> {
  await parks.addWake(workflowId, wake).catch((err) =>
    log.warn("could not leave a wake for a run at work", {
      event: "launcher.leave_wake_failed",
      fields: { workflow_id: workflowId, kind: wake.kind },
      error: err,
    }),
  );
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
  const parentCarrier = approval.traceparent ? { traceparent: approval.traceparent } : undefined;
  return startSpan(
    "launcher.route_decision",
    {
      parentCarrier,
      domain: { approval_id: approvalId, task_id: approval.task_id },
      attributes: { "conclave.approval_id": approvalId, "conclave.task_id": approval.task_id },
    },
    async () => {
      const parked = await parks.lookupAll(approvalId);
      await Promise.all(
        parked.map(async ({ workflowId, piTaskId }) => {
          await leaveWake(parks, workflowId, { kind: "approval", key: approvalId, piTaskId, status: approval.status });
          await decide(temporal, workflowId, { approvalId, piTaskId, status: approval.status });
        }),
      );
      return parked.map((p) => p.workflowId);
    },
  );
}

/** A wake that finds nobody waiting yet stays with core, which hands it out again for a few minutes. */
export async function wakeOnce(core: CoreClient, temporal: Client, parks: ParkStore): Promise<number> {
  const ids = await suppressTracing(() => core.claimApprovalWakes());
  if (!ids.length) return 0;
  const counts = await Promise.all(
    ids.map(async (id) => {
      try {
        const told = await routeDecision(core, temporal, parks, id);
        if (told === "pending" || !told.length) return 0;
        await core.approvalWakeDone(id);
        return 1;
      } catch (err) {
        log.warn(`could not wake the run waiting on ${id}`, {
          event: "launcher.wake_approval_failed",
          fields: { approval_id: id },
          error: err,
        });
        return 0;
      }
    }),
  );
  return counts.reduce<number>((sum, n) => sum + n, 0);
}

/**
 * Tell each run whose question core has settled. Core keeps handing a question out until this confirms it, or the run is
 * over, so an answer given while this service or Temporal was away still arrives. Hearing it twice does no harm.
 */
export async function wakeAnswered(core: CoreClient, temporal: Client, parks: ParkStore): Promise<number> {
  const wakes = await suppressTracing(() => core.claimQuestionWakes());
  if (!wakes.length) return 0;
  const counts = await Promise.all(
    wakes.map(async (w) => {
      const parentCarrier = w.traceparent ? { traceparent: w.traceparent } : undefined;
      try {
        await startSpan(
          "launcher.wake_answered",
          {
            parentCarrier,
            domain: { question_id: w.question_id, task_id: w.task_id, workflow_id: w.workflow_id },
            attributes: { "conclave.question_id": w.question_id, "conclave.task_id": w.task_id },
          },
          async () => {
            const piTaskId = piTaskOf(w.call_id);
            await leaveWake(parks, w.workflow_id, { kind: "question", key: w.question_id, piTaskId, status: "settled" });
            await answered(temporal, w.workflow_id, { questionId: w.question_id, piTaskId });
            await core.questionWakeDone(w.question_id);
          },
        );
        return 1;
      } catch (err) {
        log.warn(`could not wake the run that asked ${w.question_id}`, {
          event: "launcher.wake_question_failed",
          fields: { question_id: w.question_id, task_id: w.task_id },
          error: err,
        });
        return 0;
      }
    }),
  );
  return counts.reduce<number>((sum, n) => sum + n, 0);
}

/** Keep claiming until stopped. Errors (core restarting, Temporal away) wait and try again. */
export function runLauncher(core: CoreClient, temporal: Client, parks: ParkStore): () => void {
  let stopped = false;
  let sleepTimer: NodeJS.Timeout | undefined;
  let wakeSleep: (() => void) | undefined;
  /** The core before this one has no questions; there is no need to say so every other second. */
  let noQuestions = false;
  let healthyUntil = 0;
  let idleDelayMs = MIN_IDLE_MS;

  const isTemporalUp = async (): Promise<boolean> => {
    const now = Date.now();
    if (now < healthyUntil) return true;
    const ok = await reachable(temporal);
    healthyUntil = ok ? Date.now() + HEALTH_CACHE_MS : 0;
    return ok;
  };
  const invalidateHealth = () => {
    healthyUntil = 0;
  };

  void (async () => {
    while (!stopped) {
      const [started, approvalsWoken, questionsWoken] = await Promise.all([
        (async () => {
          try {
            return await launchOnce(core, temporal, await isTemporalUp(), invalidateHealth);
          } catch (err) {
            log.warn("could not claim background runs", { event: "launcher.claim_failed", error: err });
            return 0;
          }
        })(),
        (async () => {
          try {
            return await wakeOnce(core, temporal, parks);
          } catch (err) {
            log.warn("could not claim decided approvals", { event: "launcher.approval_claim_failed", error: err });
            return 0;
          }
        })(),
        (async () => {
          try {
            const n = await wakeAnswered(core, temporal, parks);
            noQuestions = false;
            return n;
          } catch (err) {
            const missing = err instanceof CoreHttpError && err.status === 404;
            if (!missing || !noQuestions) {
              log.warn("could not claim answered questions", { event: "launcher.question_claim_failed", error: err });
            }
            noQuestions = missing;
            return 0;
          }
        })(),
      ]);
      if (stopped) break;
      if (started >= BATCH) {
        idleDelayMs = ACTIVE_IDLE_MS;
        continue;
      }
      let waitMs: number;
      if (started > 0 || approvalsWoken > 0 || questionsWoken > 0) {
        waitMs = ACTIVE_IDLE_MS;
        idleDelayMs = MIN_IDLE_MS;
      } else {
        waitMs = idleDelayMs;
        idleDelayMs = Math.min(MAX_IDLE_MS, Math.round(idleDelayMs * 1.75));
      }
      await new Promise<void>((resolve) => {
        wakeSleep = resolve;
        sleepTimer = setTimeout(() => {
          sleepTimer = undefined;
          wakeSleep = undefined;
          resolve();
        }, waitMs);
      });
    }
  })();
  return () => {
    stopped = true;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = undefined;
    }
    wakeSleep?.();
    wakeSleep = undefined;
  };
}
