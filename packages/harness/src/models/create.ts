import { agent } from "@conclave/agent-defs";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { ModelRef } from "@earendil-works/pi-durable";
import { createConclaveBedrockProvider } from "./bedrock/provider.ts";
import { planner } from "./scripted/planner.ts";
import { DEFAULT_BEDROCK_MODEL_ID, isOpenRouterModelId, DEFAULT_OPENROUTER_MODEL_ID } from "./ids.ts";
import { createConclaveOpenRouterProvider } from "./openrouter/provider.ts";
import type { ConclaveModels } from "./types.ts";

function createProviderModels(
  kind: string,
  models: MutableModels,
  setOpenRouterKey: (apiKey: string | undefined) => Promise<void>,
): ConclaveModels {
  const bedrock = createConclaveBedrockProvider();
  models.setProvider(bedrock.provider);
  const openrouter = createConclaveOpenRouterProvider();
  models.setProvider(openrouter.provider);
  const faux = fauxProvider({
    provider: "conclave-scripted",
    models: [{ id: "planner", contextWindow: 200000, maxTokens: 8192 }],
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
    bedrock.ensureModel(leadModel.modelId);
    bedrock.ensureModel(specialistModel.modelId);
    return {
      models,
      model: leadModel,
      specialistModel,
      faux,
      forRole: (role: string) => (agent(role).modelTier === "specialist" ? specialistModel : leadModel),
      liveSwitchable: true,
      forActivation: () => createConclaveModels("bedrock"),
      ensureOpenRouterModel: openrouter.ensureModel,
      ensureBedrockModel: bedrock.ensureModel,
      setOpenRouterKey,
    };
  }

  if (kind === "openrouter") {
    const rawLead = process.env.CONCLAVE_MODEL_ID?.trim();
    const leadId = rawLead && isOpenRouterModelId(rawLead) ? rawLead : DEFAULT_OPENROUTER_MODEL_ID;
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
      forRole: (role: string) => (agent(role).modelTier === "specialist" ? specialistModel : leadModel),
      liveSwitchable: true,
      forActivation: () => createConclaveModels("openrouter"),
      ensureOpenRouterModel: openrouter.ensureModel,
      ensureBedrockModel: bedrock.ensureModel,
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
    ensureBedrockModel: bedrock.ensureModel,
    setOpenRouterKey,
  };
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
      models: [{ id: "planner", contextWindow: 200000, maxTokens: 8192 }],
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

  return createProviderModels(kind, models, setOpenRouterKey);
}
