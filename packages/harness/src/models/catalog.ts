import { modelsInForce } from "./in-force.ts";
import { savedPool, listAvailableModels, toOptions, canRun, hasPrice } from "./pool.ts";
import type { RuntimeModelConfig, ModelsCatalog, PoolRow } from "./types.ts";

export function resolveEffectiveModelsCatalog(rtCfg?: RuntimeModelConfig): ModelsCatalog {
  const { provider, models, lead = "", specialist = "" } = modelsInForce(rtCfg);
  const enabledWhere = (test: (p: "openrouter" | "bedrock", m: PoolRow) => boolean) =>
    (["openrouter", "bedrock"] as const).flatMap((p) =>
      (savedPool(p, rtCfg) ?? []).filter((m) => test(p, m)).map((m) => m.id),
    );
  return {
    ...(provider === "scripted"
      ? listAvailableModels(provider)
      : { provider, default_model: lead, specialist_model: specialist, models: toOptions(provider, models) }),
    unavailable: enabledWhere((p, m) => !canRun(p, m.id)),
    unpriced: enabledWhere((p, m) => canRun(p, m.id) && !hasPrice(p, m)),
  };
}
