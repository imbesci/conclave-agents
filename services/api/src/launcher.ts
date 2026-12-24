/**
 * Starts the background runs core has queued for features (review grids, monitors, checks). Core creates each task and
 * enforces the limits; this only turns claimed launches into workflows. Every API replica may run it: claims are locked
 * in core, and Temporal refuses a second workflow for the same task.
 */
import { WorkflowExecutionAlreadyStartedError, type Client } from "@temporalio/client";
import { type CoreClient, isValidThinkingLevel, type LaunchSpec } from "@conclave/harness";

import { startTask } from "@conclave/worker";

const IDLE_MS = 1_500;
const BATCH = 4;

export async function launchOnce(core: CoreClient, temporal: Client): Promise<number> {
  const claimed = await core.claimLaunches(BATCH);
  await Promise.all(claimed.map((run) => start(core, temporal, run)));
  return claimed.length;
}

async function start(core: CoreClient, temporal: Client, run: LaunchSpec): Promise<void> {
  const thinking = run.thinking_level ?? undefined;
  try {
    await startTask(temporal, run.task_id, run.prompt, {
      ...(run.model_id ? { modelId: run.model_id } : {}),
      ...(thinking && isValidThinkingLevel(thinking) ? { thinkingLevel: thinking } : {}),
    });
  } catch (err) {
    if (!(err instanceof WorkflowExecutionAlreadyStartedError)) {
      await core.launchFailed(run.launch_id, String(err)).catch(() => undefined);
      return;
    }
  }
  // If this is lost, core hands the launch out again and Temporal recognises the workflow.
  await core.launchStarted(run.launch_id).catch(() => undefined);
}

/** Keep claiming until stopped. Errors (core restarting, Temporal away) wait and try again. */
export function runLauncher(core: CoreClient, temporal: Client): () => void {
  let stopped = false;
  void (async () => {
    while (!stopped) {
      let started = 0;
      try {
        started = await launchOnce(core, temporal);
      } catch (err) {
        console.warn("launcher: could not claim background runs:", err instanceof Error ? err.message : err);
      }
      if (started < BATCH) await new Promise((r) => setTimeout(r, IDLE_MS));
    }
  })();
  return () => {
    stopped = true;
  };
}
