import { randomUUID } from "node:crypto";
import type { RunDeps, RunInput } from "./types.ts";

const RENEW_EVERY_MS = 10000;

export async function holdLease(input: RunInput, deps: RunDeps) {
  const lease = await deps.leases.acquire(input.rootTaskId, `${input.workflowId}:${randomUUID()}`);
  const renew = setInterval(() => {
    void lease.renew().catch(() => undefined);
    deps.heartbeat?.();
  }, RENEW_EVERY_MS);
  const releaseEarly = async () => {
    clearInterval(renew);
    await lease.release().catch(() => undefined);
  };
  return { lease, renew, releaseEarly };
}
