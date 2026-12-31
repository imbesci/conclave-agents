import { SCRIPTED_MODEL, curatedFor } from "./curated.ts";
import { DEFAULT_OPENROUTER_MODEL_ID, DEFAULT_BEDROCK_MODEL_ID } from "./ids.ts";
import { environmentDefaults, usablePool, savedPool } from "./pool.ts";
import type { ModelProvider, EnabledModel, RuntimeModelConfig } from "./types.ts";

export type ModelsInForce = {
  provider: ModelProvider;
  models: EnabledModel[];
  lead?: string;
  specialist?: string;
  restricted: boolean;
};

export function modelsInForce(rtCfg: RuntimeModelConfig | undefined): ModelsInForce {
  const chosen = rtCfg?.model_provider?.trim();
  if (chosen !== "openrouter" && chosen !== "bedrock") {
    const { provider, lead, specialist } = chosen
      ? { provider: "scripted" as const }
      : environmentDefaults(rtCfg);
    if (provider === "scripted") {
      const { id } = SCRIPTED_MODEL;
      return { provider, models: [{ ...SCRIPTED_MODEL }], lead: id, specialist: id, restricted: false };
    }
    const models = usablePool(provider, savedPool(provider, rtCfg) ?? curatedFor(provider), [
      lead!,
      specialist!,
    ]);
    return { provider, models, lead, specialist, restricted: false };
  }

  const saved = savedPool(chosen, rtCfg);
  const wantedLead = rtCfg?.lead_model?.trim() ?? "";
  const wantedSpec = rtCfg?.specialist_model?.trim() ?? "";
  const models = usablePool(chosen, saved ?? curatedFor(chosen), saved ? [] : [wantedLead, wantedSpec]);
  const enabled = (id: string) => (models.some((m) => m.id === id) ? id : undefined);
  const usual = chosen === "openrouter" ? DEFAULT_OPENROUTER_MODEL_ID : DEFAULT_BEDROCK_MODEL_ID;
  const lead = enabled(wantedLead) ?? (saved ? undefined : usual) ?? models[0]?.id;
  return {
    provider: chosen,
    models,
    lead,
    specialist: enabled(wantedSpec) ?? lead,
    restricted: Boolean(saved),
  };
}

export function enabledModelPool(rtCfg: RuntimeModelConfig | undefined): EnabledModel[] {
  return modelsInForce(rtCfg).models;
}

export function isEnabledModel(id: string, rtCfg: RuntimeModelConfig | undefined): boolean {
  return enabledModelPool(rtCfg).some((m) => m.id === id.trim());
}

export function noUsableModel(provider: string): string {
  const name = provider === "openrouter" ? "OpenRouter" : "Amazon Bedrock";
  return `None of the models enabled for ${name} can be called. An admin can enable another in Admin, Platform.`;
}
