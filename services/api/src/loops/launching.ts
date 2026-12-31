import {
  createLogger,
  type CoreClient,
  suppressTracing,
  isEnabledModel,
  type LaunchSpec,
  startSpan,
  isValidThinkingLevel,
} from "@conclave/harness";
import { startTask } from "@conclave/worker";
import { type Client, isGrpcServiceError, WorkflowExecutionAlreadyStartedError } from "@temporalio/client";

export const log = createLogger("conclave.agents.launcher");
export const ACTIVE_IDLE_MS = 250;
export const MIN_IDLE_MS = 500;
export const MAX_IDLE_MS = 1500;
export const HEALTH_CACHE_MS = 2500;
export const BATCH = (() => {
  const raw = Number(process.env.CONCLAVE_LAUNCHER_BATCH ?? 16);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 16;
})();
const INVALID_ARGUMENT = 3;

export async function launchOnce(
  core: CoreClient,
  temporal: Client,
  queued = true,
  onTemporalFailure?: () => void,
): Promise<number> {
  const claimed = await suppressTracing(() => core.claimLaunches(BATCH, queued));
  if (claimed.some((run) => run.model_id)) {
    const rtCfg = await core.runtimeConfig().catch(() => undefined);
    for (const run of claimed) {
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
function refused(err: unknown): boolean {
  const cause = err instanceof Error && err.cause ? err.cause : err;
  return isGrpcServiceError(cause) && cause.code === INVALID_ARGUMENT;
}
export async function reachable(temporal: Client): Promise<boolean> {
  try {
    await temporal.withDeadline(Date.now() + 5000, () => temporal.workflowService.getSystemInfo({}));
    return true;
  } catch (err) {
    log.warn("Temporal can't be reached; queued runs wait", {
      event: "launcher.temporal_unreachable",
      error: err,
    });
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
      await core.launchStarted(run.launch_id).catch(() => undefined);
    },
  );
}
