import type { Model, Api } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { isOpenRouterModelId, DEFAULT_OPENROUTER_MODEL_ID, DEFAULT_BEDROCK_MODEL_ID } from "../models/ids.ts";
import { modelsInForce } from "../models/in-force.ts";
import { baseModelOf } from "../models/pool.ts";
import type { ConclaveModels, RuntimeModelConfig } from "../models/types.ts";

export function resolveTitleModel(
  activeModels: ConclaveModels,
  effectiveProvider: string,
  rtCfg: RuntimeModelConfig | undefined,
  requestedModelId: string | undefined,
): Model<Api> | undefined {
  const envTitleModel = process.env.CONCLAVE_TITLE_MODEL_ID?.trim() || undefined;
  if (effectiveProvider !== "openrouter" && effectiveProvider !== "amazon-bedrock") {
    return activeModels.models.getModel(activeModels.model.provider, activeModels.model.modelId);
  }
  const first = (ids: readonly (string | undefined)[]): Model<Api> | undefined => {
    for (const raw of ids) {
      if (!raw || (effectiveProvider === "openrouter" && !isOpenRouterModelId(raw))) continue;
      if (effectiveProvider === "amazon-bedrock")
        activeModels.ensureBedrockModel?.(raw, baseModelOf(raw, rtCfg));
      const model =
        (effectiveProvider === "openrouter" ? activeModels.ensureOpenRouterModel?.(raw, false) : undefined) ??
        activeModels.models.getModel(effectiveProvider, raw);
      if (model) return model;
    }
    return undefined;
  };

  const configured = rtCfg?.specialist_model?.trim();
  const requested = requestedModelId?.trim();
  if (activeModels.liveSwitchable && rtCfg?.model_provider?.trim()) {
    const { lead, models, restricted } = modelsInForce(rtCfg);
    const all = models.map((m) => m.id);
    const wanted = [envTitleModel, configured, requested, lead];
    return first([...(restricted ? wanted.filter((id) => id && all.includes(id)) : wanted), ...all]);
  }

  const own = (ref: ModelRef | undefined) => (ref?.provider === effectiveProvider ? ref.modelId : undefined);
  const envLead = own(activeModels.model);
  const envSpecialist = own(activeModels.specialistModel);
  return first([
    envTitleModel,
    configured,
    envSpecialist !== activeModels.model.modelId ? envSpecialist : undefined,
    requested,
    rtCfg?.lead_model?.trim(),
    envSpecialist,
    envLead,
    effectiveProvider === "openrouter" ? DEFAULT_OPENROUTER_MODEL_ID : DEFAULT_BEDROCK_MODEL_ID,
  ]);
}
