import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import type { CoreClient } from "../core/client/client.ts";
import type { RunTimers, RunFlags } from "./state.ts";
import { countedTokens } from "./usage.ts";
import type { RunInput, RunDeps } from "./types.ts";

export function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;
}
export const DEFAULT_TASK_MS = 30 * 60 * 1000;
export const MAX_TASK_MS = Number(process.env.CONCLAVE_TASK_MAX_MS ?? 4 * 60 * 60 * 1000);
export function armAborts({
  input,
  context,
  deps,
  rtCfg,
  stopping,
  timers,
  run,
  root,
}: {
  input: RunInput;
  context: Context;
  deps: RunDeps;
  rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
  stopping: AbortController;
  timers: RunTimers;
  run: RunFlags;
  root: Conversation;
}) {
  run.onAbort = () => {
    run.abortedBySignal = true;
    stopping.abort();
    void root.abort(context, { background: true }).catch(() => undefined);
  };
  deps.signal?.addEventListener("abort", run.onAbort, { once: true });

  const cfgMaxMs =
    rtCfg?.max_task_runtime_seconds && rtCfg.max_task_runtime_seconds >= 30
      ? rtCfg.max_task_runtime_seconds * 1000
      : DEFAULT_TASK_MS;
  const effectiveMaxMs = Math.min(MAX_TASK_MS, cfgMaxMs);
  const budgetMs = Math.max(1000, Math.min(input.budgetMs ?? effectiveMaxMs, effectiveMaxMs));
  timers.budgetTimer = setTimeout(() => {
    run.abortedByBudget = true;
    stopping.abort();
    void root.abort(context, { background: true }).catch(() => undefined);
  }, budgetMs);
}
export function watchTokenBudget({
  context,
  stopping,
  tokenBudget,
  harness,
  run,
  root,
}: {
  context: Context;
  stopping: AbortController;
  tokenBudget: number | null;
  harness: Harness;
  run: RunFlags;
  root: Conversation;
}) {
  if (tokenBudget !== null) {
    let checkingUsage = false;
    let recheckUsage = false;
    const checkTokenBudget = () => {
      if (run.runSettled || run.abortedByTokenBudget || run.abortedBySignal || run.abortedByBudget) {
        return;
      }
      if (checkingUsage) {
        recheckUsage = true;
        return;
      }
      checkingUsage = true;
      void harness
        .usage(context)
        .then((usage) => {
          if (run.runSettled || run.abortedByTokenBudget || run.abortedBySignal || run.abortedByBudget) {
            return;
          }
          if (countedTokens(usage) >= tokenBudget) {
            run.abortedByTokenBudget = true;
            stopping.abort();
            void root.abort(context, { background: true }).catch(() => undefined);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          checkingUsage = false;
          if (
            recheckUsage &&
            !run.runSettled &&
            !run.abortedByTokenBudget &&
            !run.abortedBySignal &&
            !run.abortedByBudget
          ) {
            recheckUsage = false;
            checkTokenBudget();
          }
        });
    };
    const commitObs = harness.observeCommits({
      advance(pub) {
        if (run.runSettled || run.abortedByTokenBudget) return;
        const usageUpdated = pub.changes.some(
          (c) => c.type === "document" && c.kind === "change" && c.record.kind === "pi.usage",
        );
        if (usageUpdated) {
          queueMicrotask(checkTokenBudget);
        }
      },
      end() {},
    });
    run.detachCommitObserver = () => commitObs.detach();
  }
}
