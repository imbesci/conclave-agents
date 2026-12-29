/**
 * Finds runs that core still shows as running though their workflow is gone or over, and has core end them, so that they
 * don't hold a place in their room for hours. Every API replica may run it: core checks each run again before it ends it.
 */
import { WorkflowNotFoundError, type Client } from "@temporalio/client";
import { type CoreClient, CoreHttpError, createLogger, suppressTracing } from "@conclave/harness";
import { openRuns, runIsOpen } from "@conclave/worker";

const log = createLogger("conclave.agents.lost_sweep");

const EVERY_MS = 60_000;
const PAGE = 500;

/** Returns the runs that were ended. Anything but a clear answer from Temporal leaves a run alone. */
export async function sweepLost(core: CoreClient, temporal: Client): Promise<string[]> {
  const ended: string[] = [];
  let open: Set<string> | undefined;
  for (let after = ""; ; ) {
    const ids = await suppressTracing(() => core.tasksAtWork(after, PAGE));
    if (!ids.length) return ended;
    open ??= new Set(await openRuns(temporal));
    const lost: string[] = [];
    // The list of open workflows lags behind a little, so each missing one is looked up by itself.
    for (const id of ids) {
      if (open.has(id)) continue;
      try {
        if (!(await runIsOpen(temporal, id))) lost.push(id);
      } catch (err) {
        if (!(err instanceof WorkflowNotFoundError)) throw err;
        lost.push(id);
      }
    }
    if (lost.length) {
      const gone = await core.endLostTasks(lost);
      for (const id of gone) log.warn(`run ${id} has no open workflow; ended`, { event: "lost_sweep.ended", fields: { task_id: id } });
      ended.push(...gone);
    }
    if (ids.length < PAGE) return ended;
    after = ids.at(-1)!;
  }
}

export function runLostSweep(core: CoreClient, temporal: Client): () => void {
  let stopped = false;
  void (async () => {
    while (!stopped) {
      await sweepLost(core, temporal).catch((err) => {
        // The core before this one can't say which runs are at work.
        if (err instanceof CoreHttpError && [404, 405].includes(err.status)) return;
        log.warn("could not look for lost runs", { event: "lost_sweep.failed", error: err });
      });
      await new Promise((r) => setTimeout(r, EVERY_MS));
    }
  })();
  return () => {
    stopped = true;
  };
}
