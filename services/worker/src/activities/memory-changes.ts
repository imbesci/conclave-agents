import type { MemoryChangeRequestRecord } from "@conclave/harness";
import { orStop } from "./agent-tasks.ts";
import { need } from "./dependencies.ts";

export async function getMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
  const { core } = need();
  return orStop(core.getMemoryChangeRequest(requestId));
}

export async function notifyMemoryChangeStage(
  requestId: string,
  reminder = false,
): Promise<{ notified: string[] }> {
  const { core } = need();
  return orStop(core.notifyMemoryChangeRequest(requestId, reminder));
}

export async function applyMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
  const { core } = need();
  return orStop(core.applyMemoryChangeRequest(requestId));
}

export async function expireMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
  const { core } = need();
  return orStop(core.expireMemoryChangeRequest(requestId));
}
