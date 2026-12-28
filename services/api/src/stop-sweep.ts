/**
 * Makes sure that a stopped run ends. Core is asked, again and again, which of the open workflows belong to a run that
 * was stopped, so it holds whoever stopped it, and whether or not this service, Temporal or the worker was there at the
 * time. Every API replica may run it: telling or ending a workflow twice does no harm.
 */
import { WorkflowNotFoundError, type Client } from "@temporalio/client";
import type { CoreClient } from "@conclave/harness";
import { cancel, openRuns, terminate } from "@conclave/worker";

/** How long a run gets to end by itself, with its usage and last words saved, before its workflow is ended for it. */
const STOP_GRACE_S = 45;
const EVERY_MS = 15_000;
const BATCH = 500;

/** Returns the runs whose workflow it had to end. */
export async function sweepStopped(core: CoreClient, temporal: Client): Promise<string[]> {
  const open = await openRuns(temporal);
  const ended: string[] = [];
  for (let i = 0; i < open.length; i += BATCH) {
    for (const [id, ago] of Object.entries(await core.stoppedTasks(open.slice(i, i + BATCH)))) {
      try {
        if (ago < STOP_GRACE_S) {
          await cancel(temporal, id);
          continue;
        }
        await terminate(temporal, id);
        ended.push(id);
        console.warn(`run ${id} did not stop by itself; its workflow was ended`);
      } catch (err) {
        // It ended in the meantime.
        if (err instanceof WorkflowNotFoundError) continue;
        console.warn(`run ${id} was stopped, but its workflow could not be ended:`, err instanceof Error ? err.message : err);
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
        console.warn("could not look for stopped runs that go on:", err instanceof Error ? err.message : err),
      );
      await new Promise((r) => setTimeout(r, EVERY_MS));
    }
  })();
  return () => {
    stopped = true;
  };
}
