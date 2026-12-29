/**
 * Makes sure that a stopped run ends. Core is asked, again and again, which of the open workflows belong to a run that
 * was stopped, so it holds whoever stopped it, and whether or not this service, Temporal or the worker was there at the
 * time. Every API replica may run it: telling or ending a workflow twice does no harm.
 */
import { WorkflowNotFoundError, type Client } from "@temporalio/client";
import { type CoreClient, createLogger, suppressTracing } from "@conclave/harness";
import { cancel, openRuns, terminate } from "@conclave/worker";

const log = createLogger("conclave.agents.stop_sweep");

/** How long a run gets to end by itself, with its usage and last words saved, before its workflow is ended for it. */
const STOP_GRACE_S = 45;
const EVERY_MS = 15_000;
const BATCH = 500;

/** Returns the runs whose workflow it had to end. */
export async function sweepStopped(core: CoreClient, temporal: Client): Promise<string[]> {
  const open = await openRuns(temporal);
  const ended: string[] = [];
  for (let i = 0; i < open.length; i += BATCH) {
    for (const [id, ago] of Object.entries(await suppressTracing(() => core.stoppedTasks(open.slice(i, i + BATCH))))) {
      try {
        if (ago < STOP_GRACE_S) {
          await cancel(temporal, id);
          continue;
        }
        await terminate(temporal, id);
        ended.push(id);
        log.warn(`run ${id} did not stop by itself; workflow terminated`, { event: "stop_sweep.terminated", fields: { task_id: id } });
      } catch (err) {
        // It ended in the meantime.
        if (err instanceof WorkflowNotFoundError) continue;
        log.warn(`run ${id} was stopped, but its workflow could not be ended`, {
          event: "stop_sweep.terminate_failed",
          fields: { task_id: id },
          error: err,
        });
      }
    }
  }
  return ended;
}

export function runStopSweep(core: CoreClient, temporal: Client): () => void {
  let stopped = false;
  void (async () => {
    while (!stopped) {
      await sweepStopped(core, temporal).catch((err) =>
        log.warn("could not look for stopped runs that go on", { event: "stop_sweep.failed", error: err }),
      );
      await new Promise((r) => setTimeout(r, EVERY_MS));
    }
  })();
  return () => {
    stopped = true;
  };
}
