import type { FeatureRequestRecord } from "@conclave/harness";
import { orStop } from "./agent-tasks.ts";
import { need } from "./dependencies.ts";

export async function getFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
  const { core } = need();
  return orStop(core.getFeatureRequest(requestId));
}

export async function notifyFeatureStage(
  requestId: string,
  reminder = false,
): Promise<{ notified: string[] }> {
  const { core } = need();
  return orStop(core.notifyFeatureRequest(requestId, reminder));
}

export async function applyFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
  const { core } = need();
  return orStop(core.applyFeatureRequest(requestId));
}

export async function revertFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
  const { core } = need();
  return orStop(core.revertFeatureRequest(requestId));
}

export async function expireFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
  const { core } = need();
  return orStop(core.expireFeatureRequest(requestId));
}
