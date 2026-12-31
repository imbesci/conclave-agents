import { type Api, clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { CoreClient } from "../../core/client/client.ts";
import { defaultThinkingForRole } from "../../delegation/effort.ts";
import { modelsInForce } from "../../models/in-force.ts";
import { baseModelOf } from "../../models/pool.ts";
import { isValidThinkingLevel, type ThinkingLevel } from "../../models/thinking.ts";
import type { Gathered } from "../context/gathering.ts";
import type { Assignment } from "../state.ts";
import type { DelegationConfig } from "./delegation-config.ts";
import { createModelPool } from "./pool.ts";
import { createModelResolvers } from "./resolving.ts";
import { thinkingLevelsByRole } from "./thinking.ts";

export function chooseModels({ input, task, def }: Assignment, gathered: Gathered, sharedCore: CoreClient) {
  const { rtCfg, activeModels, cfgProvider, effectiveProvider } = gathered;
  const cfg = (rtCfg ?? {}) as DelegationConfig;
  const requestedThinking = isValidThinkingLevel(input.thinkingLevel) ? input.thinkingLevel : undefined;
  const configuredThinking = thinkingLevelsByRole(cfg);
  const enableDynamicReasoning = (
    requestedThinking ? [requestedThinking] : [configuredThinking(def.role), configuredThinking("subagent")]
  ).some((level) => level && level !== "off");

  const inForce =
    activeModels.liveSwitchable && cfgProvider && effectiveProvider !== "conclave-scripted"
      ? modelsInForce(rtCfg)
      : undefined;
  const callable = (id: string): Model<Api> | undefined => {
    if (effectiveProvider === "amazon-bedrock") activeModels.ensureBedrockModel?.(id, baseModelOf(id, rtCfg));
    const added =
      effectiveProvider === "openrouter"
        ? activeModels.ensureOpenRouterModel?.(id, enableDynamicReasoning)
        : undefined;
    return added ?? activeModels.models.getModel(effectiveProvider, id);
  };

  const { choice, resolveModelForRole, resolveModelForTier } = createModelResolvers({
    task,
    rtCfg,
    activeModels,
    effectiveProvider,
    requestedModelId: input.modelId?.trim() || undefined,
    enableDynamicReasoning,
    inForce,
    callable,
  });
  const resolveThinkingLevelForRole = (role: string, ref: ModelRef): ThinkingLevel | undefined => {
    const wanted = requestedThinking ?? configuredThinking(role) ?? defaultThinkingForRole(role);
    const model = activeModels.models.getModel(ref.provider, ref.modelId);
    if (!model) return wanted === "off" ? "off" : undefined;
    return clampThinkingLevel(model, wanted) as ThinkingLevel;
  };
  const precheckedRootModel = resolveModelForRole(def.role);
  const { pool, explainFailure } = createModelPool({
    sharedCore,
    task,
    rtCfg,
    activeModels,
    effectiveProvider,
    cfg,
    inForce,
    callable,
    resolveModelForTier,
    precheckedRootModel,
  });
  return {
    cfg,
    requestedThinking,
    choice,
    resolveModelForTier,
    resolveThinkingLevelForRole,
    precheckedRootModel,
    pool,
    explainFailure,
  };
}
export type ChosenModels = ReturnType<typeof chooseModels>;
