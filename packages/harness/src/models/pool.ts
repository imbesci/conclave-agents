import { isBedrockModelId, hasBedrockPrice, bedrockGroup, bedrockModel } from "./bedrock/catalog.ts";
import { catalogFor, curatedFor, SCRIPTED_MODEL } from "./curated.ts";
import { isOpenRouterModelId, DEFAULT_OPENROUTER_MODEL_ID, DEFAULT_BEDROCK_MODEL_ID } from "./ids.ts";
import {
  modelGroupFromId,
  optionFromStaticModel,
  DYNAMIC_GEMINI_RE,
  DYNAMIC_GEMINI_THINKING_LEVELS,
} from "./options.ts";
import type {
  RuntimeModelConfig,
  PoolRow,
  EnabledModel,
  ModelProvider,
  ModelsCatalog,
  ModelOption,
} from "./types.ts";

export function canRun(provider: "openrouter" | "bedrock", id: string): boolean {
  return (
    catalogFor(provider).has(id) ||
    (provider === "openrouter" ? isOpenRouterModelId(id) : isBedrockModelId(id))
  );
}

export function baseModelOf(id: string, rtCfg: RuntimeModelConfig | undefined): string | undefined {
  const rows = [...(rtCfg?.enabled_models ?? []), ...(rtCfg?.model_pools?.bedrock ?? [])];
  return rows.find((m) => m.id === id && m.base_model)?.base_model;
}
export function hasPrice(provider: "openrouter" | "bedrock", m: PoolRow): boolean {
  return provider === "bedrock"
    ? hasBedrockPrice(m.id, m.base_model)
    : catalogFor(provider).has(m.id) || isFree(m.id);
}
export const isFree = (id: string) => id.endsWith(":free");
export function usablePool(
  provider: "openrouter" | "bedrock",
  pool: readonly { id: string; name: string; note?: string; base_model?: string }[],
  defaults: readonly string[],
): EnabledModel[] {
  const listed = pool.filter((m) => canRun(provider, m.id));
  const missing = [...new Set(defaults)].filter(
    (id) => canRun(provider, id) && !listed.some((m) => m.id === id),
  );
  return [
    ...missing.map((id) => ({
      id,
      name: curatedFor(provider).find((c) => c.id === id)?.name ?? catalogFor(provider).get(id)?.name ?? id,
      note: "",
    })),
    ...listed,
  ].map((m: Partial<PoolRow> & { id: string; name: string }) => ({
    provider,
    id: m.id,
    name: m.name,
    note: m.note ?? "",
    ...(m.base_model ? { base_model: m.base_model } : {}),
  }));
}

export function listAvailableModels(
  provider: ModelProvider,
  defaultModel?: string,
  specialistModel?: string,
  pool?: readonly { id: string; name: string; note?: string }[],
): ModelsCatalog {
  if (provider === "scripted") {
    return {
      provider: "scripted",
      default_model: SCRIPTED_MODEL.id,
      specialist_model: SCRIPTED_MODEL.id,
      models: [
        {
          id: SCRIPTED_MODEL.id,
          name: SCRIPTED_MODEL.name,
          group: "Demo",
          note: SCRIPTED_MODEL.note,
          reasoning: false,
          thinking_levels: ["off"],
        },
      ],
    };
  }

  const effDefault =
    defaultModel?.trim() ||
    (provider === "openrouter" ? DEFAULT_OPENROUTER_MODEL_ID : DEFAULT_BEDROCK_MODEL_ID);
  const effSpec = specialistModel?.trim() || effDefault;
  const models = toOptions(
    provider,
    usablePool(provider, pool ?? curatedFor(provider), [effDefault, effSpec]),
  );
  return { provider, default_model: effDefault, specialist_model: effSpec, models };
}
export function toOptions(provider: "openrouter" | "bedrock", pool: readonly EnabledModel[]): ModelOption[] {
  const curated = curatedFor(provider);
  const byId = catalogFor(provider);
  return pool.map((m): ModelOption => {
    const group =
      curated.find((c) => c.id === m.id)?.group ??
      (provider === "bedrock" ? bedrockGroup(m.id, m.base_model) : modelGroupFromId(m.id));
    const known = provider === "bedrock" ? bedrockModel(m.id, m.base_model) : byId.get(m.id);
    if (known) return optionFromStaticModel(known, m.name, group, m.note);
    return {
      id: m.id,
      name: m.name,
      group,
      note: m.note,
      reasoning: true,
      thinking_levels: DYNAMIC_GEMINI_RE.test(m.id)
        ? [...DYNAMIC_GEMINI_THINKING_LEVELS]
        : ["off", "minimal", "low", "medium", "high"],
    };
  });
}
export function environmentDefaults(rtCfg: RuntimeModelConfig | undefined): {
  provider: ModelProvider;
  lead?: string;
  specialist?: string;
} {
  const wanted = (process.env.CONCLAVE_MODEL_PROVIDER ?? "scripted").trim();
  const provider: ModelProvider =
    wanted === "openrouter" ? "openrouter" : wanted === "bedrock" ? "bedrock" : "scripted";

  if (provider === "openrouter") {
    const own = (id: string | undefined) => (isOpenRouterModelId(id) ? id!.trim() : undefined);
    const envLead = own(process.env.CONCLAVE_MODEL_ID) ?? DEFAULT_OPENROUTER_MODEL_ID;
    const envSpec = own(process.env.CONCLAVE_SPECIALIST_MODEL_ID) ?? envLead;
    return {
      provider,
      lead: own(rtCfg?.lead_model) ?? envLead,
      specialist: own(rtCfg?.specialist_model || rtCfg?.lead_model) ?? envSpec,
    };
  }

  if (provider === "bedrock") {
    const envLead = process.env.CONCLAVE_MODEL_ID?.trim() || DEFAULT_BEDROCK_MODEL_ID;
    const envSpec = process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim() || envLead;
    const cfgLead = rtCfg?.lead_model?.trim();
    const cfgSpec = rtCfg?.specialist_model?.trim();
    return {
      provider,
      lead: isBedrockModelId(cfgLead) ? cfgLead : envLead,
      specialist: isBedrockModelId(cfgSpec) ? cfgSpec : envSpec,
    };
  }

  return { provider };
}
export function savedPool(
  provider: "openrouter" | "bedrock",
  rtCfg: RuntimeModelConfig | undefined,
): PoolRow[] | undefined {
  const served = rtCfg?.enabled_models?.filter((m) => m.provider === provider) ?? [];
  if (served.length) return served;
  return (
    rtCfg?.model_pools?.[provider] ?? (rtCfg?.enabled_models && rtCfg.model_provider?.trim() ? [] : undefined)
  );
}
