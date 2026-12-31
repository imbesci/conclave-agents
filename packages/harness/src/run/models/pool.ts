import type { Model, Api } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { CoreClient } from "../../core/client/client.ts";
import type { TaskRecord } from "../../core/records/tasks.ts";
import type { PoolModel } from "../../delegation/effort.ts";
import { isProviderAuthError, failureReason } from "../../models/failures.ts";
import { type ModelsInForce, enabledModelPool } from "../../models/in-force.ts";
import { type ConclaveModels } from "../../models/types.ts";
import { runLog } from "../log.ts";
import type { RunDeps } from "../types.ts";
import type { DelegationConfig } from "./delegation-config.ts";

export function createModelPool({
  allDeps,
  task,
  rtCfg,
  activeModels,
  effectiveProvider,
  cfg,
  inForce,
  callable,
  resolveModelForTier,
  precheckedRootModel,
}: {
  allDeps: RunDeps;
  task: TaskRecord;
  rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
  activeModels: ConclaveModels;
  effectiveProvider: string;
  cfg: DelegationConfig;
  inForce: ModelsInForce | undefined;
  callable: (id: string) => Model<Api> | undefined;
  resolveModelForTier: (tier: "lead" | "specialist") => ModelRef;
  precheckedRootModel: ModelRef;
}) {
  const served: { provider?: string; id?: string; name?: string; note?: string }[] =
    rtCfg && (effectiveProvider === "openrouter" || effectiveProvider === "amazon-bedrock")
      ? (inForce?.models ?? enabledModelPool(rtCfg))
      : Array.isArray(cfg.enabled_models)
        ? cfg.enabled_models
        : [];
  const configuredPool = served.flatMap((m): PoolModel[] => {
    const id = typeof m?.id === "string" ? m.id.trim() : "";
    const provider = m?.provider === "bedrock" ? "amazon-bedrock" : m?.provider;
    if (!id || (provider && provider !== effectiveProvider)) return [];
    const known = callable(id);
    return known ? [{ provider: effectiveProvider, id, name: m.name || known.name, note: m.note ?? "" }] : [];
  });
  const ownPool = (): PoolModel[] => {
    const lead = precheckedRootModel;
    const fast = resolveModelForTier("specialist");
    const named = (ref: ModelRef, note: string): PoolModel => ({
      provider: ref.provider,
      id: ref.modelId,
      name: activeModels.models.getModel(ref.provider, ref.modelId)?.name ?? ref.modelId,
      note,
    });
    return [
      named(lead, "the model you run on"),
      ...(fast.modelId === lead.modelId && fast.provider === lead.provider
        ? []
        : [named(fast, "quicker and cheaper, for simple lookups and mechanical work")]),
    ];
  };
  const pool = configuredPool.length || inForce?.restricted ? configuredPool : ownPool();
  const explainFailure = (reason: string, detail: unknown, ref: ModelRef | undefined): string => {
    if (reason === "model_error") {
      if (ref?.provider === "openrouter" && isProviderAuthError(detail)) {
        allDeps.core.invalidateProviderSecret?.("openrouter");
      }
      runLog.warn(`${ref?.modelId ?? "the model"} failed in task ${task.task_id}`, {
        event: "harness.model_error",
        fields: { task_id: task.task_id, provider: ref?.provider, model_id: ref?.modelId },
        error: detail,
      });
    }
    const name = served.find((m) => m.id === ref?.modelId)?.name;
    return failureReason(reason, detail, ref && { provider: ref.provider, name: name || ref.modelId });
  };
  return { pool, explainFailure };
}
