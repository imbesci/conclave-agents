import { type CoreClient, type ParkStore, CoreHttpError } from "@conclave/harness";
import type { Client } from "@temporalio/client";
import {
  MIN_IDLE_MS,
  reachable,
  HEALTH_CACHE_MS,
  launchOnce,
  log,
  BATCH,
  ACTIVE_IDLE_MS,
  MAX_IDLE_MS,
} from "./launching.ts";
import { wakeOnce, wakeAnswered } from "./waking.ts";

export function runLauncher(core: CoreClient, temporal: Client, parks: ParkStore): () => void {
  let stopped = false;
  let sleepTimer: NodeJS.Timeout | undefined;
  let wakeSleep: (() => void) | undefined;
  let noQuestions = false;
  let healthyUntil = 0;
  let idleDelayMs = MIN_IDLE_MS;

  const isTemporalUp = async (): Promise<boolean> => {
    const now = Date.now();
    if (now < healthyUntil) return true;
    const ok = await reachable(temporal);
    healthyUntil = ok ? Date.now() + HEALTH_CACHE_MS : 0;
    return ok;
  };
  const invalidateHealth = () => {
    healthyUntil = 0;
  };

  void (async () => {
    while (!stopped) {
      const [started, approvalsWoken, questionsWoken] = await Promise.all([
        (async () => {
          try {
            return await launchOnce(core, temporal, await isTemporalUp(), invalidateHealth);
          } catch (err) {
            log.warn("could not claim background runs", { event: "launcher.claim_failed", error: err });
            return 0;
          }
        })(),
        (async () => {
          try {
            return await wakeOnce(core, temporal, parks);
          } catch (err) {
            log.warn("could not claim decided approvals", {
              event: "launcher.approval_claim_failed",
              error: err,
            });
            return 0;
          }
        })(),
        (async () => {
          try {
            const n = await wakeAnswered(core, temporal, parks);
            noQuestions = false;
            return n;
          } catch (err) {
            const missing = err instanceof CoreHttpError && err.status === 404;
            if (!missing || !noQuestions) {
              log.warn("could not claim answered questions", {
                event: "launcher.question_claim_failed",
                error: err,
              });
            }
            noQuestions = missing;
            return 0;
          }
        })(),
      ]);
      if (stopped) break;
      if (started >= BATCH) {
        idleDelayMs = ACTIVE_IDLE_MS;
        continue;
      }
      let waitMs: number;
      if (started > 0 || approvalsWoken > 0 || questionsWoken > 0) {
        waitMs = ACTIVE_IDLE_MS;
        idleDelayMs = MIN_IDLE_MS;
      } else {
        waitMs = idleDelayMs;
        idleDelayMs = Math.min(MAX_IDLE_MS, Math.round(idleDelayMs * 1.75));
      }
      await new Promise<void>((resolve) => {
        wakeSleep = resolve;
        sleepTimer = setTimeout(() => {
          sleepTimer = undefined;
          wakeSleep = undefined;
          resolve();
        }, waitMs);
      });
    }
  })();
  return () => {
    stopped = true;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = undefined;
    }
    wakeSleep?.();
    wakeSleep = undefined;
  };
}
