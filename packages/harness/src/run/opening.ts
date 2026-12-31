import type { AgentDefinition } from "@conclave/agent-defs";
import type { Context } from "@earendil-works/chord/context";
import type { CacheRetention } from "@earendil-works/pi-ai";
import { type Registry, type ToolRegistration, type Wake, Harness } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import type { RuntimeConfigSnapshot } from "../core/settings.ts";
import type { ConclaveModels } from "../models/types.ts";
import type { ModelChoice } from "./state.ts";
import { prepareResume } from "./journal.ts";
import { fenced } from "../state/fencing.ts";
import { type Lease } from "../state/types.ts";
import { otelTelemetry } from "../observability/pi-telemetry.ts";
import type { RunInput, RunDeps, RunOutcome } from "./types.ts";

const SHORT_CACHE_ROLES = new Set(["extractor", "checker", "watcher"]);
export function resolveCacheRetentionSetting(role: string): CacheRetention {
  const raw = process.env.PI_CACHE_RETENTION?.trim();
  if (raw === "none" || raw === "short" || raw === "long") return raw;
  return SHORT_CACHE_ROLES.has(role) ? "short" : "long";
}
export async function openHarness({
  input,
  context,
  deps,
  def,
  dir,
  rtCfg,
  activeModels,
  effectiveProvider,
  resolvedOpenRouterKey,
  choice,
  registry,
  lease,
  releaseEarly,
  onWake,
}: {
  input: RunInput;
  context: Context;
  deps: RunDeps;
  def: AgentDefinition;
  dir: string;
  rtCfg: RuntimeConfigSnapshot | undefined;
  activeModels: ConclaveModels;
  effectiveProvider: string;
  resolvedOpenRouterKey: string;
  choice: ModelChoice;
  registry: Registry<ToolRegistration>;
  lease: Lease;
  releaseEarly: () => Promise<void>;
  onWake: (wake: Wake) => void;
}) {
  let harness: Harness;
  try {
    const decided = await prepareResume({
      input,
      dir,
      rtCfg,
      activeModels,
      effectiveProvider,
      resolvedOpenRouterKey,
      choice,
      releaseEarly,
    });
    if (decided !== undefined) return { outcome: decided satisfies RunOutcome };

    const storage = fenced(
      await (deps.openStorage ?? ((d) => openNodeJsonlStorage(d, context, { fsync: true })))(dir),
      lease,
    );
    harness = await Harness.open(
      storage,
      {
        models: activeModels.models,
        registry,
        onWake,
        identity: { attribution: null },
        telemetry: otelTelemetry(),
        settings: {
          toolExecution: "parallel",
          retry: { maxRetries: 3 },
          stream: { cacheRetention: resolveCacheRetentionSetting(def.role) },
          progress: { persistWithinMs: Infinity },
        },
      },
      context,
    );
  } catch (err) {
    await releaseEarly();
    throw err;
  }
  return { harness };
}
