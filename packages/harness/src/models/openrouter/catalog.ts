import type { Model, Api } from "@earendil-works/pi-ai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { MAX_OUTPUT_TOKENS } from "../limits.ts";

let cachedBaseOpenRouter: ReturnType<typeof openrouterProvider> | undefined;
let cachedOpenRouterById: Map<string, Model<Api>> | undefined;
function baseOpenRouterProvider(): ReturnType<typeof openrouterProvider> {
  return (cachedBaseOpenRouter ??= openrouterProvider());
}

export function openrouterCatalogMap(): Map<string, Model<Api>> {
  if (!cachedOpenRouterById) {
    cachedOpenRouterById = new Map(
      baseOpenRouterProvider()
        .getModels()
        .map((m) => [m.id, m]),
    );
  }
  return cachedOpenRouterById;
}
type PreparedOpenRouterBase = {
  base: ReturnType<typeof openrouterProvider>;
  effectiveBaseUrl: string;
  models: Model<"anthropic-messages" | "openai-completions">[];
  allModels: ReturnType<NonNullable<ReturnType<typeof openrouterProvider>["getAllModels"]>>;
  byId: Map<string, Model<"anthropic-messages" | "openai-completions">>;
};
const preparedOpenRouterCache = new Map<string, PreparedOpenRouterBase>();
export function getPreparedOpenRouterBase(customBaseUrl: string | undefined): PreparedOpenRouterBase {
  const key = customBaseUrl ?? "";
  const hit = preparedOpenRouterCache.get(key);
  if (hit) return hit;

  const base = baseOpenRouterProvider();
  const effectiveBaseUrl = customBaseUrl ?? base.baseUrl ?? "https://openrouter.ai/api/v1";
  const applyBase = <T extends Model<Api>>(m: T): T => ({
    ...m,
    ...(customBaseUrl ? { baseUrl: customBaseUrl } : {}),
    maxTokens: Math.min(m.maxTokens, MAX_OUTPUT_TOKENS),
  });
  const models = base.getModels().map((m) => applyBase(m));
  const rawAll = base.getAllModels ? base.getAllModels() : base.getModels();
  const allModels = rawAll.map((m) => ("maxTokens" in m ? applyBase(m as Model<Api>) : m)) as ReturnType<
    NonNullable<typeof base.getAllModels>
  >;
  const byId = new Map(models.map((m) => [m.id, m]));
  const prepared: PreparedOpenRouterBase = { base, effectiveBaseUrl, models, allModels, byId };
  if (preparedOpenRouterCache.size >= 16) {
    const oldest = preparedOpenRouterCache.keys().next().value;
    if (oldest !== undefined) preparedOpenRouterCache.delete(oldest);
  }
  preparedOpenRouterCache.set(key, prepared);
  return prepared;
}
