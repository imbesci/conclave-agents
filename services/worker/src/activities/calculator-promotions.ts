import type { CalculatorPromotionRecord } from "@conclave/harness";
import { orStop } from "./agent-tasks.ts";
import { need } from "./dependencies.ts";

export async function getCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
  const { core } = need();
  return orStop(core.getCalculatorPromotion(requestId));
}

export async function notifyCalculatorPromotionStage(
  requestId: string,
  reminder = false,
): Promise<{ notified: string[] }> {
  const { core } = need();
  return orStop(core.notifyCalculatorPromotion(requestId, reminder));
}

export async function applyCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
  const { core } = need();
  return orStop(core.applyCalculatorPromotion(requestId));
}

export async function expireCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
  const { core } = need();
  return orStop(core.expireCalculatorPromotion(requestId));
}
