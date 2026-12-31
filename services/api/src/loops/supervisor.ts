import type { Client } from "@temporalio/client";
import {
  type CoreClient,
  CoreHttpError,
  createLogger,
  suppressTracing,
  type SupervisedWork,
} from "@conclave/harness";
import { ensureSupervised, workClosed } from "@conclave/worker";

const log = createLogger("conclave.agents.supervisor");

const EVERY_MS = 2_000;
const AGAIN_MS = 60_000;
const AT_ONCE = 8;

export type Seen = Map<string, { work: SupervisedWork; at: number }>;

export async function superviseOnce(
  core: CoreClient,
  temporal: Client,
  seen: Seen,
  now = Date.now(),
): Promise<number> {
  const open = new Map(
    (await suppressTracing(() => core.supervised())).map((work) => [`${work.kind}:${work.id}`, work]),
  );
  const todo: (() => Promise<void>)[] = [];
  for (const [key, work] of open) {
    const before = seen.get(key);
    const moved = before?.work.rev !== work.rev;
    if (!moved && now - before!.at < AGAIN_MS) continue;
    todo.push(async () => {
      await ensureSupervised(temporal, work, { moved });
      seen.set(key, { work, at: now });
    });
  }
  const asked = todo.length;
  for (const [key, { work }] of seen) {
    if (open.has(key)) continue;
    todo.push(async () => {
      await workClosed(temporal, work);
      seen.delete(key);
    });
  }
  while (todo.length) {
    const results = await Promise.allSettled(todo.splice(0, AT_ONCE).map((run) => run()));
    const failed = results.find((r) => r.status === "rejected");
    if (failed)
      log.warn("supervisor: could not reach a workflow", {
        event: "supervisor.workflow_unreachable",
        error: failed.reason,
      });
  }
  return asked;
}

export function runSupervisor(core: CoreClient, temporal: Client): () => void {
  let stopped = false;
  const seen: Seen = new Map();
  void (async () => {
    while (!stopped) {
      await superviseOnce(core, temporal, seen).catch((err) => {
        if (err instanceof CoreHttpError && err.status === 404) return;
        log.warn("supervisor: could not read what is open", { event: "supervisor.poll_failed", error: err });
      });
      await new Promise((r) => setTimeout(r, EVERY_MS));
    }
  })();
  return () => {
    stopped = true;
  };
}
