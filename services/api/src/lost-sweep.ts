import { WorkflowNotFoundError, type Client } from "@temporalio/client";
import { type CoreClient, CoreHttpError, createLogger, suppressTracing } from "@conclave/harness";
import { openRuns, runIsOpen } from "@conclave/worker";

const log = createLogger("conclave.agents.lost_sweep");

const EVERY_MS = 60_000;
const PAGE = 500;

export async function sweepLost(core: CoreClient, temporal: Client): Promise<string[]> {
  const ended: string[] = [];
  let open: Set<string> | undefined;
  for (let after = ""; ;) {
    const ids = await suppressTracing(() => core.tasksAtWork(after, PAGE));
    if (!ids.length) return ended;
    open ??= new Set(await openRuns(temporal));
    const lost: string[] = [];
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
      for (const id of gone)
        log.warn(`run ${id} has no open workflow; ended`, {
          event: "lost_sweep.ended",
          fields: { task_id: id },
        });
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
