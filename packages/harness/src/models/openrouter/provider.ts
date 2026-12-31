import type { Model, Api } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { UNKNOWN_PRICE } from "../bedrock/ids.ts";
import { OPENROUTER_MODEL_ID_RE } from "../ids.ts";
import { DYNAMIC_GEMINI_RE, DYNAMIC_GEMINI_THINKING_LEVEL_MAP } from "../options.ts";
import { isFree } from "../pool.ts";
import { getPreparedOpenRouterBase } from "./catalog.ts";

export function createConclaveOpenRouterProvider() {
  const customBaseUrl = process.env.OPENROUTER_BASE_URL?.trim().replace(/\/+$/, "") || undefined;
  const {
    base,
    effectiveBaseUrl,
    models: baseModels,
    allModels: baseAllModels,
    byId: baseById,
  } = getPreparedOpenRouterBase(customBaseUrl);
  const dynamicModels = new Map<string, Model<"openai-completions">>();
  let mergedModels: Model<"anthropic-messages" | "openai-completions">[] = baseModels;
  let mergedAllModels = baseAllModels;

  const rebuildMerged = () => {
    mergedModels = [...baseModels, ...dynamicModels.values()];
    mergedAllModels = [...baseAllModels, ...dynamicModels.values()];
  };

  const ensureModel = (rawId: string, enableReasoning = false): Model<Api> | undefined => {
    const id = rawId.trim();
    if (!id || !OPENROUTER_MODEL_ID_RE.test(id)) return undefined;
    const existing = baseById.get(id);
    if (existing) return existing;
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
        cost: isFree(id) ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : { ...UNKNOWN_PRICE },
        contextWindow: 128000,
        maxTokens: 16384,
      };
      dynamicModels.set(id, dyn);
      rebuildMerged();
    } else if (enableReasoning && !dyn.reasoning) {
      dyn = { ...dyn, reasoning: true };
      dynamicModels.set(id, dyn);
      rebuildMerged();
    }
    return dyn;
  };

  const provider: Provider<"anthropic-messages" | "openai-completions"> = {
    ...base,
    baseUrl: effectiveBaseUrl,
    getModels: () => mergedModels,
    getAllModels: () => mergedAllModels,
  };

  return { provider, ensureModel };
}
