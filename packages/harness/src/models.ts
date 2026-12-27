/**
 * Models. Supports:
 * - Amazon Bedrock (IAM role on AWS, no API keys)
 * - OpenRouter (API key via OPENROUTER_API_KEY or admin-stored encrypted secret)
 * - Scripted local planner (deterministic offline demo / CI)
 *
 * All three real providers are registered on non-test runtimes so platform admins can switch between
 * scripted, OpenRouter, and Bedrock live from Admin -> Platform without restarting worker pods.
 *
 * People and agents pick only from the pool of models an admin enabled for the provider in use (`enabledModelPool`).
 * CONCLAVE_MODEL_ID and CONCLAVE_SPECIALIST_MODEL_ID name defaults, not choices: they apply where Admin -> Platform
 * leaves the provider or a model blank. A default in force is always in the pool, even when no admin listed it, so a
 * deployment or a test that sets one keeps working. Once an admin picks a lead model, CONCLAVE_MODEL_ID adds nothing.
 */
import { InMemoryCredentialStore, type Api, type Model } from "@earendil-works/pi-ai";
import {
  clampThinkingLevel,
  createModels,
  getSupportedThinkingLevels,
  type Models,
  type Provider,
} from "@earendil-works/pi-ai/models";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
  type FauxProviderHandle,
  type FauxResponseFactory,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import type { ModelRef } from "@earendil-works/pi-durable";
import { agent } from "@conclave/agent-defs";

export const DEFAULT_BEDROCK_MODEL_ID = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
export const DEFAULT_OPENROUTER_MODEL_ID = "anthropic/claude-sonnet-4.5";

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isValidThinkingLevel(v: unknown): v is ThinkingLevel {
  return (
    typeof v === "string" &&
    (THINKING_LEVELS as readonly string[]).includes(v)
  );
}

export type ModelOption = {
  id: string;
  name: string;
  group: string;
  /** One line from an admin: what it is good for, and how fast and expensive it is next to the others. */
  note: string;
  reasoning: boolean;
  thinking_levels: ThinkingLevel[];
};

export type ModelProvider = "openrouter" | "bedrock" | "scripted";

/** A model an admin enabled, as core serves it. */
export type EnabledModel = { provider: ModelProvider; id: string; name: string; note: string };

/** The part of core's runtime config that decides which models may be used. */
export type RuntimeModelConfig = {
  model_provider?: string;
  lead_model?: string;
  specialist_model?: string;
  enabled_models?: { provider: string; id: string; name: string; note: string }[];
  model_pools?: Record<string, { id: string; name: string; note: string }[]>;
};

export type ModelsCatalog = {
  provider: ModelProvider;
  default_model: string;
  specialist_model: string;
  models: ModelOption[];
};

export type ConclaveModels = {
  models: Models;
  model: ModelRef;
  specialistModel?: ModelRef;
  faux?: FauxProviderHandle;
  forRole?: (role: string) => ModelRef;
  /** True when scripted/bedrock/openrouter are all registered and live runtimeConfig switching is enabled. */
  liveSwitchable?: boolean;
  /** Create an activation-scoped copy with its own isolated InMemoryCredentialStore (prevents concurrent key races). */
  forActivation?: () => ConclaveModels;
  /** Register any arbitrary OpenRouter model ID (falls back to openai-completions when not in the static catalog). */
  ensureOpenRouterModel?: (
    modelId: string,
    enableReasoning?: boolean,
  ) => Model<Api> | undefined;
  /** Set or clear the in-memory OpenRouter API key (overrides OPENROUTER_API_KEY env when set). */
  setOpenRouterKey?: (apiKey: string | undefined) => Promise<void>;
};

export { DEMO_LABEL, DEMO_NOTICE, keywords, planner, sampleFor } from "./scripted-planner.ts";
import { planner } from "./scripted-planner.ts";

/** OpenRouter model IDs always carry a provider prefix, e.g. `anthropic/claude-sonnet-4.5` or `openai/gpt-4o`. */
export const OPENROUTER_MODEL_ID_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/+-]{1,180}$/;

export function isOpenRouterModelId(id: string | undefined): boolean {
  return Boolean(id && OPENROUTER_MODEL_ID_RE.test(id.trim()));
}

// What each provider offers when core serves no pool (a core from before pools). Also says which group a model is shown in.
const CURATED_OPENROUTER: ReadonlyArray<{
  id: string;
  name: string;
  group: string;
}> = [
  { id: "anthropic/claude-opus-4.6", name: "Claude Opus 4.6", group: "Anthropic" },
  { id: "anthropic/claude-sonnet-4.6", name: "Claude Sonnet 4.6", group: "Anthropic" },
  { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", group: "Anthropic" },
  { id: "anthropic/claude-opus-4.5", name: "Claude Opus 4.5", group: "Anthropic" },
  { id: "anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5", group: "Anthropic" },
  { id: "openai/gpt-5.4", name: "GPT-5.4", group: "OpenAI" },
  { id: "openai/gpt-5.2", name: "GPT-5.2", group: "OpenAI" },
  { id: "openai/gpt-5-mini", name: "GPT-5 Mini", group: "OpenAI" },
  { id: "openai/gpt-4.1", name: "GPT-4.1", group: "OpenAI" },
  { id: "google/gemini-3.1-pro-preview", name: "Gemini 3.1 Pro", group: "Google" },
  { id: "google/gemini-3.5-flash", name: "Gemini 3.5 Flash", group: "Google" },
  { id: "google/gemini-2.5-pro-preview", name: "Gemini 2.5 Pro", group: "Google" },
  { id: "deepseek/deepseek-r1-0528", name: "DeepSeek R1", group: "DeepSeek" },
];

const CURATED_BEDROCK: ReadonlyArray<{
  id: string;
  name: string;
  group: string;
}> = [
  { id: "us.anthropic.claude-opus-4-6-v1", name: "Claude Opus 4.6", group: "Anthropic" },
  { id: "us.anthropic.claude-sonnet-4-6", name: "Claude Sonnet 4.6", group: "Anthropic" },
  { id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", name: "Claude Sonnet 4.5", group: "Anthropic" },
  { id: "us.anthropic.claude-opus-4-5-20251101-v1:0", name: "Claude Opus 4.5", group: "Anthropic" },
  { id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5", group: "Anthropic" },
  { id: "amazon.nova-pro-v1:0", name: "Amazon Nova Pro", group: "Amazon" },
  { id: "amazon.nova-2-lite-v1:0", name: "Amazon Nova 2 Lite", group: "Amazon" },
];

let cachedOpenRouterById: Map<string, Model<Api>> | undefined;
let cachedBedrockById: Map<string, Model<Api>> | undefined;

function openrouterCatalogMap(): Map<string, Model<Api>> {
  if (!cachedOpenRouterById) {
    cachedOpenRouterById = new Map(
      openrouterProvider()
        .getModels()
        .map((m) => [m.id, m]),
    );
  }
  return cachedOpenRouterById;
}

function bedrockCatalogMap(): Map<string, Model<Api>> {
  if (!cachedBedrockById) {
    cachedBedrockById = new Map(
      amazonBedrockProvider()
        .getModels()
        .map((m) => [m.id, m]),
    );
  }
  return cachedBedrockById;
}

function modelGroupFromId(id: string): string {
  const prefix = id.split("/")[0]?.toLowerCase() ?? "";
  if (prefix === "anthropic" || id.includes("anthropic")) return "Anthropic";
  if (prefix === "openai") return "OpenAI";
  if (prefix === "google") return "Google";
  if (prefix === "deepseek") return "DeepSeek";
  if (prefix === "meta-llama") return "Meta";
  if (prefix === "x-ai") return "xAI";
  if (id.startsWith("amazon.")) return "Amazon";
  return prefix ? prefix[0]!.toUpperCase() + prefix.slice(1) : "Custom";
}

function optionFromStaticModel(
  m: Model<Api>,
  displayName?: string,
  group?: string,
  note = "",
): ModelOption {
  const levels = getSupportedThinkingLevels(m) as ThinkingLevel[];
  return {
    id: m.id,
    name: displayName ?? m.name.replace(/^[A-Za-z0-9._-]+:\s*/, ""),
    group: group ?? modelGroupFromId(m.id),
    note,
    reasoning: Boolean(m.reasoning),
    thinking_levels: levels.length ? levels : ["off"],
  };
}

const DYNAMIC_GEMINI_RE = /^google\/gemini-/i;
const DYNAMIC_GEMINI_THINKING_LEVEL_MAP = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: null,
} as const;
const DYNAMIC_GEMINI_THINKING_LEVELS: ThinkingLevel[] = Object.entries(
  DYNAMIC_GEMINI_THINKING_LEVEL_MAP,
)
  .filter(([, mapped]) => mapped !== null)
  .map(([level]) => level) as ThinkingLevel[];

const SCRIPTED_MODEL: EnabledModel = {
  provider: "scripted",
  id: "planner",
  name: "Offline Demo Planner",
  note: "Scripted demo that needs no model. It is the only choice while the demo provider is on.",
};

function curatedFor(provider: "openrouter" | "bedrock") {
  return provider === "openrouter" ? CURATED_OPENROUTER : CURATED_BEDROCK;
}

function catalogFor(provider: "openrouter" | "bedrock"): Map<string, Model<Api>> {
  return provider === "openrouter" ? openrouterCatalogMap() : bedrockCatalogMap();
}

/** OpenRouter takes any well-formed id. Bedrock takes only the ids this version knows how to call. */
function canRun(provider: "openrouter" | "bedrock", id: string): boolean {
  return catalogFor(provider).has(id) || (provider === "openrouter" && isOpenRouterModelId(id));
}

/** The pool without models that can't run here, and with the defaults in force first if nobody listed them. */
function usablePool(
  provider: "openrouter" | "bedrock",
  pool: readonly { id: string; name: string; note?: string }[],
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
  ].map((m) => ({ provider, id: m.id, name: m.name, note: m.note ?? "" }));
}

/** The catalog people pick from: `pool` (the curated list when none is given) and the defaults in force. */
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
  const curated = curatedFor(provider);
  const byId = catalogFor(provider);

  const models = usablePool(provider, pool ?? curated, [effDefault, effSpec]).map((m): ModelOption => {
    const group = curated.find((c) => c.id === m.id)?.group ?? modelGroupFromId(m.id);
    const known = byId.get(m.id);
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

  return { provider, default_model: effDefault, specialist_model: effSpec, models };
}

/** The provider in use and the models that run when nobody picks one. */
function defaultsInForce(rtCfg: RuntimeModelConfig | undefined): {
  provider: ModelProvider;
  lead?: string;
  specialist?: string;
} {
  const cfgProvider = rtCfg?.model_provider?.trim() ?? "";
  const wanted = cfgProvider || (process.env.CONCLAVE_MODEL_PROVIDER ?? "scripted").trim();
  const provider: ModelProvider =
    wanted === "openrouter" ? "openrouter" : wanted === "bedrock" ? "bedrock" : "scripted";

  if (provider === "openrouter") {
    const rawEnvLead = process.env.CONCLAVE_MODEL_ID?.trim();
    const envLead =
      rawEnvLead && isOpenRouterModelId(rawEnvLead)
        ? rawEnvLead
        : DEFAULT_OPENROUTER_MODEL_ID;
    const rawEnvSpec = process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim();
    const envSpec =
      rawEnvSpec && isOpenRouterModelId(rawEnvSpec) ? rawEnvSpec : envLead;
    const rawCfgLead = rtCfg?.lead_model?.trim();
    const lead =
      !rawCfgLead || (!cfgProvider && !isOpenRouterModelId(rawCfgLead))
        ? envLead
        : rawCfgLead;
    const rawCfgSpec = (rtCfg?.specialist_model || rtCfg?.lead_model)?.trim();
    const specialist =
      !rawCfgSpec || (!cfgProvider && !isOpenRouterModelId(rawCfgSpec))
        ? envSpec
        : rawCfgSpec;
    return { provider, lead, specialist };
  }

  if (provider === "bedrock") {
    const byId = bedrockCatalogMap();
    const envLead =
      process.env.CONCLAVE_MODEL_ID?.trim() || DEFAULT_BEDROCK_MODEL_ID;
    const envSpec =
      process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim() || envLead;
    const cfgLead = rtCfg?.lead_model?.trim();
    const cfgSpec = rtCfg?.specialist_model?.trim();
    return {
      provider,
      lead: cfgLead && byId.has(cfgLead) ? cfgLead : envLead,
      specialist: cfgSpec && byId.has(cfgSpec) ? cfgSpec : envSpec,
    };
  }

  return { provider };
}

/**
 * The models that may be used now, for the provider in use. `rtCfg` is what `CoreClient.runtimeConfig` returned.
 *
 * With no provider chosen in Admin -> Platform, CONCLAVE_MODEL_PROVIDER chooses it. Core may not know that setting, so
 * its `enabled_models` can be for another provider; `model_pools` has every provider's list.
 */
export function enabledModelPool(rtCfg: RuntimeModelConfig | undefined): EnabledModel[] {
  const { provider, lead, specialist } = defaultsInForce(rtCfg);
  if (provider === "scripted") return [{ ...SCRIPTED_MODEL }];
  const served = rtCfg?.enabled_models?.filter((m) => m.provider === provider) ?? [];
  const pool = served.length ? served : (rtCfg?.model_pools?.[provider] ?? curatedFor(provider));
  return usablePool(provider, pool, [lead!, specialist!]);
}

/** Whether a run or a subagent may name this model. */
export function isEnabledModel(id: string, rtCfg: RuntimeModelConfig | undefined): boolean {
  return enabledModelPool(rtCfg).some((m) => m.id === id.trim());
}

export function resolveEffectiveModelsCatalog(rtCfg?: RuntimeModelConfig): ModelsCatalog {
  const { provider, lead, specialist } = defaultsInForce(rtCfg);
  return listAvailableModels(provider, lead, specialist, enabledModelPool(rtCfg));
}

export { clampThinkingLevel };

/** OpenRouter sets credit aside for the longest answer a call may give, and refuses the call when the balance can't cover
 * it. Some models allow about a million tokens, so ask for no more than an answer here ever needs. */
export const MAX_OUTPUT_TOKENS = 65_536;

/** Why a run stopped, in words for the person who asked. */
export function failureReason(reason: string, detail?: unknown): string {
  if (reason !== "model_error") return reason;
  const said = typeof detail === "string" ? detail : detail == null ? "" : JSON.stringify(detail);
  const status = /^\s*(\d{3})\b/.exec(said)?.[1];
  if (status === "402" || /requires more credits|insufficient credits/i.test(said))
    return "the model account has run low on credit. An admin can add credit, or you can pick a cheaper model and ask again";
  if (status === "429") return "the model is getting too many requests right now. Try again in a minute, or pick another model";
  if (status === "401" || status === "403") return "the model provider refused the saved key. An admin can check it in Admin, Platform";
  return "the model returned an error. Try again, or pick another model";
}

function createConclaveOpenRouterProvider() {
  const base = openrouterProvider();
  const customBaseUrl =
    process.env.OPENROUTER_BASE_URL?.trim().replace(/\/+$/, "") || undefined;
  const effectiveBaseUrl =
    customBaseUrl ?? base.baseUrl ?? "https://openrouter.ai/api/v1";
  const dynamicModels = new Map<string, Model<"openai-completions">>();

  const applyBase = <T extends Model<Api>>(m: T): T => ({
    ...m,
    ...(customBaseUrl ? { baseUrl: customBaseUrl } : {}),
    maxTokens: Math.min(m.maxTokens, MAX_OUTPUT_TOKENS),
  });

  const ensureModel = (
    rawId: string,
    enableReasoning = false,
  ): Model<Api> | undefined => {
    const id = rawId.trim();
    if (!id || !OPENROUTER_MODEL_ID_RE.test(id)) return undefined;
    const existing = base.getModels().find((m) => m.id === id);
    if (existing) return applyBase(existing);
    const isDynamicGemini = DYNAMIC_GEMINI_RE.test(id);
    let dyn = dynamicModels.get(id);
    if (!dyn) {
      dyn = {
        id,
        name: id,
        api: "openai-completions",
        provider: "openrouter",
        baseUrl: effectiveBaseUrl,
        reasoning: enableReasoning || isDynamicGemini,
        ...(isDynamicGemini
          ? {
              thinkingLevelMap: { ...DYNAMIC_GEMINI_THINKING_LEVEL_MAP },
              compat: {
                thinkingFormat: "openrouter",
                supportsStrictMode: true,
                sendSessionAffinityHeaders: true,
              },
            }
          : {}),
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 16_384,
      };
      dynamicModels.set(id, dyn);
    } else if (enableReasoning && !dyn.reasoning) {
      dyn = { ...dyn, reasoning: true };
      dynamicModels.set(id, dyn);
    }
    return dyn;
  };

  const provider: Provider<"anthropic-messages" | "openai-completions"> = {
    ...base,
    baseUrl: effectiveBaseUrl,
    getModels: () => [
      ...base.getModels().map((m) => applyBase(m)),
      ...dynamicModels.values(),
    ],
    getAllModels: () => [
      ...(base.getAllModels ? base.getAllModels() : base.getModels()).map((m) =>
        "maxTokens" in m ? applyBase(m as Model<Api>) : m,
      ) as ReturnType<NonNullable<typeof base.getAllModels>>,
      ...dynamicModels.values(),
    ],
  };

  return { provider, ensureModel };
}

export function createConclaveModels(
  kind = process.env.CONCLAVE_MODEL_PROVIDER ?? "scripted",
): ConclaveModels {
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  const setOpenRouterKey = async (apiKey: string | undefined): Promise<void> => {
    const cleaned = apiKey?.trim();
    if (cleaned) {
      await credentials.modify("openrouter", async () => ({
        type: "api_key",
        key: cleaned,
      }));
    } else {
      await credentials.delete("openrouter");
    }
  };

  if (kind === "faux") {
    const faux = fauxProvider({
      provider: "conclave-scripted",
      models: [{ id: "planner", contextWindow: 200_000, maxTokens: 8192 }],
    });
    models.setProvider(faux.provider);
    const ref: ModelRef = { provider: "conclave-scripted", modelId: "planner" };
    return {
      models,
      model: ref,
      specialistModel: ref,
      faux,
      forRole: () => ref,
      liveSwitchable: false,
    };
  }

  // Register all three providers so platform_config.model_provider can switch live without worker restarts.
  models.setProvider(amazonBedrockProvider());
  const openrouter = createConclaveOpenRouterProvider();
  models.setProvider(openrouter.provider);
  const faux = fauxProvider({
    provider: "conclave-scripted",
    models: [{ id: "planner", contextWindow: 200_000, maxTokens: 8192 }],
  });
  const step: FauxResponseFactory = (...a) => {
    faux.appendResponses([step]);
    return planner(...a);
  };
  faux.setResponses([step]);
  models.setProvider(faux.provider);

  if (kind === "bedrock") {
    const leadModel: ModelRef = {
      provider: "amazon-bedrock",
      modelId: process.env.CONCLAVE_MODEL_ID?.trim() || DEFAULT_BEDROCK_MODEL_ID,
    };
    const specialistModel: ModelRef = {
      provider: "amazon-bedrock",
      modelId: process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim() || leadModel.modelId,
    };
    return {
      models,
      model: leadModel,
      specialistModel,
      faux,
      forRole: (role: string) =>
        agent(role).modelTier === "specialist" ? specialistModel : leadModel,
      liveSwitchable: true,
      forActivation: () => createConclaveModels("bedrock"),
      ensureOpenRouterModel: openrouter.ensureModel,
      setOpenRouterKey,
    };
  }

  if (kind === "openrouter") {
    const rawLead = process.env.CONCLAVE_MODEL_ID?.trim();
    const leadId =
      rawLead && isOpenRouterModelId(rawLead) ? rawLead : DEFAULT_OPENROUTER_MODEL_ID;
    const rawSpec = process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim();
    const specId = rawSpec && isOpenRouterModelId(rawSpec) ? rawSpec : leadId;
    openrouter.ensureModel(leadId);
    openrouter.ensureModel(specId);
    const leadModel: ModelRef = { provider: "openrouter", modelId: leadId };
    const specialistModel: ModelRef = { provider: "openrouter", modelId: specId };
    return {
      models,
      model: leadModel,
      specialistModel,
      faux,
      forRole: (role: string) =>
        agent(role).modelTier === "specialist" ? specialistModel : leadModel,
      liveSwitchable: true,
      forActivation: () => createConclaveModels("openrouter"),
      ensureOpenRouterModel: openrouter.ensureModel,
      setOpenRouterKey,
    };
  }

  const ref: ModelRef = { provider: "conclave-scripted", modelId: "planner" };
  return {
    models,
    model: ref,
    specialistModel: ref,
    faux,
    forRole: () => ref,
    liveSwitchable: true,
    forActivation: () => createConclaveModels("scripted"),
    ensureOpenRouterModel: openrouter.ensureModel,
    setOpenRouterKey,
  };
}
