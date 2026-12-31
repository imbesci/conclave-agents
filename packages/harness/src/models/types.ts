import type { Models } from "@earendil-works/pi-ai/models";
import type { FauxProviderHandle } from "@earendil-works/pi-ai/providers/faux";
import type { Model, Api } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { ThinkingLevel } from "./thinking.ts";

export type ModelOption = {
  id: string;
  name: string;
  group: string;
  note: string;
  reasoning: boolean;
  thinking_levels: ThinkingLevel[];
};

export type ModelProvider = "openrouter" | "bedrock" | "scripted";

export type EnabledModel = {
  provider: ModelProvider;
  id: string;
  name: string;
  note: string;
  base_model?: string;
};
export type PoolRow = Omit<EnabledModel, "provider">;

export type RuntimeModelConfig = {
  model_provider?: string;
  lead_model?: string;
  specialist_model?: string;
  enabled_models?: ({ provider: string } & PoolRow)[];
  model_pools?: Record<string, PoolRow[]>;
};

export type ModelsCatalog = {
  provider: ModelProvider;
  default_model: string;
  specialist_model: string;
  models: ModelOption[];
  unavailable?: string[];
  unpriced?: string[];
};

export type ConclaveModels = {
  models: Models;
  model: ModelRef;
  specialistModel?: ModelRef;
  faux?: FauxProviderHandle;
  forRole?: (role: string) => ModelRef;
  liveSwitchable?: boolean;
  forActivation?: () => ConclaveModels;
  ensureOpenRouterModel?: (modelId: string, enableReasoning?: boolean) => Model<Api> | undefined;
  ensureBedrockModel?: (modelId: string, baseModel?: string) => Model<Api> | undefined;
  setOpenRouterKey?: (apiKey: string | undefined) => Promise<void>;
};
