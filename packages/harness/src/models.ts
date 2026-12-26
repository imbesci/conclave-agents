/**
 * Models. Supports:
 * - Amazon Bedrock (IAM role on AWS, no API keys)
 * - OpenRouter (API key via OPENROUTER_API_KEY or admin-stored encrypted secret + any free-text model ID)
 * - Scripted local planner (deterministic offline demo / CI)
 *
 * All three real providers are registered on non-test runtimes so platform admins can switch between
 * scripted, OpenRouter, and Bedrock live from Admin -> Platform without restarting worker pods.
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
  reasoning: boolean;
  thinking_levels: ThinkingLevel[];
};

export type ModelsCatalog = {
  provider: "openrouter" | "bedrock" | "scripted";
  default_model: string;
  specialist_model: string;
  allow_custom: boolean;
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
): ModelOption {
  const levels = getSupportedThinkingLevels(m) as ThinkingLevel[];
  return {
    id: m.id,
    name: displayName ?? m.name.replace(/^[A-Za-z0-9._-]+:\s*/, ""),
    group: group ?? modelGroupFromId(m.id),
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

export function listAvailableModels(
  provider: "openrouter" | "bedrock" | "scripted",
  defaultModel?: string,
  specialistModel?: string,
): ModelsCatalog {
  if (provider === "scripted") {
    return {
      provider: "scripted",
      default_model: "planner",
      specialist_model: "planner",
      allow_custom: false,
      models: [
        {
          id: "planner",
          name: "Offline Demo Planner",
          group: "Demo",
          reasoning: false,
          thinking_levels: ["off"],
        },
      ],
    };
  }

  const byId =
    provider === "openrouter" ? openrouterCatalogMap() : bedrockCatalogMap();
  const curated =
    provider === "openrouter" ? CURATED_OPENROUTER : CURATED_BEDROCK;
  const fallbackDefault =
    provider === "openrouter"
      ? DEFAULT_OPENROUTER_MODEL_ID
      : DEFAULT_BEDROCK_MODEL_ID;
  const effDefault = defaultModel?.trim() || fallbackDefault;
  const effSpec = specialistModel?.trim() || effDefault;

  const seen = new Set<string>();
  const options: ModelOption[] = [];

  const pushExtra = (id: string) => {
    if (!id || seen.has(id)) return;
    if (curated.some((c) => c.id === id)) return;
    const mod = byId.get(id);
    if (mod) {
      seen.add(id);
      options.push(optionFromStaticModel(mod));
    } else if (provider === "openrouter" && isOpenRouterModelId(id)) {
      seen.add(id);
      options.push({
        id,
        name: id,
        group: modelGroupFromId(id),
        reasoning: true,
        thinking_levels: DYNAMIC_GEMINI_RE.test(id)
          ? [...DYNAMIC_GEMINI_THINKING_LEVELS]
          : ["off", "minimal", "low", "medium", "high"],
      });
    }
  };

  pushExtra(effDefault);
  pushExtra(effSpec);

  for (const item of curated) {
    if (seen.has(item.id)) continue;
    const mod = byId.get(item.id);
    if (!mod) continue;
    seen.add(item.id);
    options.push(optionFromStaticModel(mod, item.name, item.group));
  }

  return {
    provider,
    default_model: effDefault,
    specialist_model: effSpec,
    allow_custom: provider === "openrouter",
    models: options,
  };
}

export function resolveEffectiveModelsCatalog(rtCfg?: {
  model_provider?: string;
  lead_model?: string;
  specialist_model?: string;
}): ModelsCatalog {
  const envRaw = (process.env.CONCLAVE_MODEL_PROVIDER ?? "scripted").trim();
  const envProvider: "openrouter" | "bedrock" | "scripted" =
    envRaw === "openrouter"
      ? "openrouter"
      : envRaw === "bedrock"
        ? "bedrock"
        : "scripted";
  const cfgProvider = rtCfg?.model_provider?.trim() ?? "";
  const provider: "openrouter" | "bedrock" | "scripted" = cfgProvider
    ? cfgProvider === "openrouter"
      ? "openrouter"
      : cfgProvider === "bedrock"
        ? "bedrock"
        : "scripted"
    : envProvider;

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
    const defaultModel =
      !rawCfgLead || (!cfgProvider && !isOpenRouterModelId(rawCfgLead))
        ? envLead
        : rawCfgLead;
    const rawCfgSpec = (rtCfg?.specialist_model || rtCfg?.lead_model)?.trim();
    const specialistModel =
      !rawCfgSpec || (!cfgProvider && !isOpenRouterModelId(rawCfgSpec))
        ? envSpec
        : rawCfgSpec;
    return listAvailableModels("openrouter", defaultModel, specialistModel);
  }

  if (provider === "bedrock") {
    const byId = bedrockCatalogMap();
    const envLead =
      process.env.CONCLAVE_MODEL_ID?.trim() || DEFAULT_BEDROCK_MODEL_ID;
    const envSpec =
      process.env.CONCLAVE_SPECIALIST_MODEL_ID?.trim() || envLead;
    const cfgLead = rtCfg?.lead_model?.trim();
    const cfgSpec = rtCfg?.specialist_model?.trim();
    const defaultModel =
      cfgLead && byId.has(cfgLead) ? cfgLead : envLead;
    const specialistModel =
      cfgSpec && byId.has(cfgSpec) ? cfgSpec : envSpec;
    return listAvailableModels("bedrock", defaultModel, specialistModel);
  }

  return listAvailableModels("scripted");
}

/** Validate a user-supplied per-run model override against the active provider. Returns an error string if invalid. */
export function validateModelOverride(
  provider: "openrouter" | "bedrock" | "scripted",
  modelId: string | undefined,
): string | undefined {
  const id = modelId?.trim();
  if (!id) return undefined;
  if (id.length > 200) return "model_id must be 200 characters or fewer";
  if (provider === "scripted") return undefined;
  if (provider === "openrouter") {
    if (!isOpenRouterModelId(id)) {
      return `Invalid OpenRouter model ID "${id}". Enter a model ID such as "anthropic/claude-sonnet-4.5" or "openai/gpt-5.4".`;
    }
    return undefined;
  }
  if (!bedrockCatalogMap().has(id)) {
    return `Unrecognized Amazon Bedrock model ID "${id}". Choose a model from the available Bedrock catalog.`;
  }
  return undefined;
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
