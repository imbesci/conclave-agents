import { RunInterrupted } from "./interruptions.ts";
import type { OpenRun, Submission } from "./state.ts";

export function createSubmissionWaiter({
  context,
  deps,
  stopping,
  timers,
  harness,
  run,
  freeSlots,
}: OpenRun & { freeSlots: () => Promise<boolean> }) {
  const waitFor = (sent: Submission) =>
    new Promise<Awaited<ReturnType<Submission["wait"]>> | undefined>((resolve, reject) => {
      run.onInterrupt = () => {
        stopping.abort();
        reject(new RunInterrupted());
      };
      deps.interrupted?.addEventListener("abort", run.onInterrupt, { once: true });
      if (deps.interrupted?.aborted) run.onInterrupt();
      sent.wait(context).then(resolve, reject);
      timers.quiet = () => {
        clearTimeout(timers.quietTimer);
        timers.quietTimer = setTimeout(() => {
          if (harness.wake().active) return;
          freeSlots().then((woke) => {
            if (woke) timers.quiet();
            else if (!harness.wake().active) resolve(undefined);
          }, reject);
        }, 250);
      };
      if (!harness.wake().active) timers.quiet();
    });
  return waitFor;
}
