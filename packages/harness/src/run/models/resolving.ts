import { agent } from "@conclave/agent-defs";
import type { Model, Api } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { CoreClient } from "../../core/client/client.ts";
import type { TaskRecord } from "../../core/records/tasks.ts";
import { type ModelsInForce, noUsableModel } from "../../models/in-force.ts";
import { type ConclaveModels } from "../../models/types.ts";
import {
  isOpenRouterModelId,
  DEFAULT_OPENROUTER_MODEL_ID,
  DEFAULT_BEDROCK_MODEL_ID,
} from "../../models/ids.ts";
import { runLog } from "../log.ts";
import type { ModelChoice } from "../state.ts";

type ModelSetting = {
  task: TaskRecord;
  rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
  activeModels: ConclaveModels;
  requestedModelId: string | undefined;
  enableDynamicReasoning: boolean;
  callable: (id: string) => Model<Api> | undefined;
  choice: ModelChoice;
  isSpec: boolean;
  base: ModelRef;
};

function resolveOpenRouterModel({
  rtCfg,
  activeModels,
  requestedModelId,
  enableDynamicReasoning,
  choice,
  isSpec,
  base,
}: ModelSetting): ModelRef {
  let modelId: string;
  if (requestedModelId) {
    modelId = requestedModelId;
  } else {
    const rawCfgModel = (isSpec ? rtCfg?.specialist_model || rtCfg?.lead_model : rtCfg?.lead_model)?.trim();
    const baseFallback = base.provider === "openrouter" ? base.modelId : DEFAULT_OPENROUTER_MODEL_ID;
    modelId = rawCfgModel && isOpenRouterModelId(rawCfgModel) ? rawCfgModel : baseFallback;
  }
  const registered =
    activeModels.ensureOpenRouterModel?.(modelId, enableDynamicReasoning) ??
    activeModels.models.getModel("openrouter", modelId);
  if (!registered) {
    choice.invalidModelReason = `Invalid OpenRouter model ID "${modelId}". Enter a model ID such as "anthropic/claude-sonnet-4.5" or "openai/gpt-5.4".`;
    return { provider: "openrouter", modelId: DEFAULT_OPENROUTER_MODEL_ID };
  }
  return { provider: "openrouter", modelId: registered.id };
}

function resolveBedrockModel(
  { task, rtCfg, requestedModelId, callable, choice, isSpec, base }: ModelSetting,
  wanted: string,
): ModelRef {
  const baseModelId = base.provider === "amazon-bedrock" ? base.modelId : DEFAULT_BEDROCK_MODEL_ID;
  if (requestedModelId) {
    if (callable(requestedModelId)) {
      return { provider: "amazon-bedrock", modelId: requestedModelId };
    }
    choice.invalidModelReason = `Invalid Amazon Bedrock model ID "${requestedModelId}". Enter a model ID such as "us.anthropic.claude-sonnet-4-6", or an ARN.`;
    return { provider: "amazon-bedrock", modelId: baseModelId };
  }
  const candidate = (isSpec ? rtCfg?.specialist_model : rtCfg?.lead_model)?.trim();
  if (!candidate) {
    return { provider: "amazon-bedrock", modelId: baseModelId };
  }
  if (callable(candidate)) {
    return { provider: "amazon-bedrock", modelId: candidate };
  }
  runLog.warn(
    `ignoring malformed amazon-bedrock model override "${candidate}" for ${wanted}; falling back to "${baseModelId}"`,
    { event: "harness.bedrock_model_fallback", fields: { task_id: task.task_id } },
  );
  return { provider: "amazon-bedrock", modelId: baseModelId };
}

export function createModelResolvers({
  task,
  rtCfg,
  activeModels,
  effectiveProvider,
  requestedModelId,
  enableDynamicReasoning,
  inForce,
  callable,
}: {
  task: TaskRecord;
  rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
  activeModels: ConclaveModels;
  effectiveProvider: string;
  requestedModelId: string | undefined;
  enableDynamicReasoning: boolean;
  inForce: ModelsInForce | undefined;
  callable: (id: string) => Model<Api> | undefined;
}) {
  const choice: ModelChoice = {};
  const chosenModel = (tier: "lead" | "specialist", force: ModelsInForce): string | undefined => {
    const enabled = (id: string | undefined) =>
      id && (!force.restricted || force.models.some((m) => m.id === id)) && callable(id) ? id : undefined;
    const configured =
      (tier === "specialist" && rtCfg?.specialist_model?.trim()) || rtCfg?.lead_model?.trim();
    const picked =
      enabled(requestedModelId) ?? enabled(force[tier]) ?? force.models.find((m) => enabled(m.id))?.id;
    const wanted = requestedModelId ?? configured;
    if (picked && wanted && picked !== wanted) {
      runLog.warn(`${wanted} isn't enabled or can't run here; task ${task.task_id} uses ${picked}`, {
        event: "harness.model_fallback",
        fields: { task_id: task.task_id, wanted, picked },
      });
    }
    return picked;
  };
  const resolveModelForRole = (role: string): ModelRef =>
    resolveModel(agent(role).modelTier, activeModels.forRole?.(role) ?? activeModels.model, `role "${role}"`);
  const resolveModelForTier = (tier: "lead" | "specialist"): ModelRef =>
    resolveModel(
      tier,
      (tier === "specialist" && activeModels.specialistModel) || activeModels.model,
      `the ${tier} tier`,
    );
  const resolveModel = (tier: "lead" | "specialist", base: ModelRef, wanted: string): ModelRef => {
    const isSpec = tier === "specialist";
    const provider = effectiveProvider;

    if (provider === "conclave-scripted") {
      return { provider: "conclave-scripted", modelId: "planner" };
    }

    if (inForce && (inForce.restricted || !requestedModelId)) {
      const modelId = chosenModel(tier, inForce);
      if (!modelId) choice.invalidModelReason = noUsableModel(provider);
      return { provider, modelId: modelId ?? "" };
    }

    const setting: ModelSetting = {
      task,
      rtCfg,
      activeModels,
      requestedModelId,
      enableDynamicReasoning,
      callable,
      choice,
      isSpec,
      base,
    };
    if (provider === "openrouter") return resolveOpenRouterModel(setting);
    if (provider === "amazon-bedrock") return resolveBedrockModel(setting, wanted);

    return base;
  };
  return { choice, resolveModelForRole, resolveModelForTier };
}
