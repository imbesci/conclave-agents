import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { RunTimers, RunFlags } from "../state.ts";
import type { Lease } from "../../state/types.ts";
import type { RunDeps } from "../types.ts";

export const CLOSE_WAIT_MS = 5000;
export async function closeRun({
  context,
  deps,
  lease,
  renew,
  timers,
  harness,
  run,
}: {
  context: Context;
  deps: RunDeps;
  lease: Lease;
  renew: NodeJS.Timeout;
  timers: RunTimers;
  harness: Harness;
  run: RunFlags;
}) {
  run.runSettled = true;
  if (run.onAbort) deps.signal?.removeEventListener("abort", run.onAbort);
  if (run.onInterrupt) deps.interrupted?.removeEventListener("abort", run.onInterrupt);
  timers.quiet = () => {};
  clearTimeout(timers.quietTimer);
  clearTimeout(timers.budgetTimer);
  clearTimeout(run.streamFlushTimer);
  clearInterval(timers.steerTimer);
  clearInterval(timers.wakeTimer);
  clearInterval(renew);
  run.detachCommitObserver?.();
  run.detachObserver?.();
  try {
    const closed = harness.close(context);
    if (deps.interrupted?.aborted) {
      closed.catch(() => undefined);
      await Promise.race([closed, new Promise((r) => setTimeout(r, CLOSE_WAIT_MS))]);
    } else {
      await closed;
    }
  } finally {
    await lease.release().catch(() => undefined);
  }
}
