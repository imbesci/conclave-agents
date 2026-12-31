import { WorkflowNotFoundError, type Client } from "@temporalio/client";
import { type CoreClient, createLogger, suppressTracing } from "@conclave/harness";
import { cancel, openRuns, terminate } from "@conclave/worker";

const log = createLogger("conclave.agents.stop_sweep");

const STOP_GRACE_S = 45;
const EVERY_MS = 15_000;
const BATCH = 500;

export async function sweepStopped(core: CoreClient, temporal: Client): Promise<string[]> {
  const open = await openRuns(temporal);
  const ended: string[] = [];
  for (let i = 0; i < open.length; i += BATCH) {
    for (const [id, ago] of Object.entries(
      await suppressTracing(() => core.stoppedTasks(open.slice(i, i + BATCH))),
    )) {
      try {
        if (ago < STOP_GRACE_S) {
          await cancel(temporal, id);
          continue;
        }
        await terminate(temporal, id);
        ended.push(id);
        log.warn(`run ${id} did not stop by itself; workflow terminated`, {
          event: "stop_sweep.terminated",
          fields: { task_id: id },
        });
      } catch (err) {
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
