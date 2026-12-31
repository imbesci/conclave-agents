import type { CoreClient } from "../../core/client/client.ts";
import type { RunDeps, RunOutcome } from "../types.ts";

export async function loadProviderSettings(deps: RunDeps) {
  let rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
  try {
    rtCfg = await deps.core.runtimeConfig();
  } catch (err) {
    if (deps.models.liveSwitchable) {
      return {
        outcome: {
          kind: "failed",
          reason: `Failed to load runtime provider configuration from conclave-core: ${err instanceof Error ? err.message : String(err)}`,
        } satisfies RunOutcome,
      };
    }
    rtCfg = undefined;
  }
  if (deps.models.liveSwitchable && !rtCfg) {
    return {
      outcome: {
        kind: "failed",
        reason: "Failed to load runtime provider configuration from conclave-core",
      } satisfies RunOutcome,
    };
  }

  const activeModels = deps.models.forActivation ? deps.models.forActivation() : deps.models;

  const cfgProvider = rtCfg?.model_provider?.trim() ?? "";
  const effectiveProvider =
    activeModels.liveSwitchable && cfgProvider
      ? cfgProvider === "bedrock"
        ? "amazon-bedrock"
        : cfgProvider === "openrouter"
          ? "openrouter"
          : "conclave-scripted"
      : activeModels.model.provider;

  const openRouterSecretPromise: Promise<{ key: string; error?: string }> = (async () => {
    if (activeModels.liveSwitchable && rtCfg?.openrouter_secret_stored) {
      try {
        const sec = await deps.core.getInternalProviderSecret("openrouter");
        if (sec.configured && sec.api_key.trim()) {
          const key = sec.api_key.trim();
          await activeModels.setOpenRouterKey?.(key);
          return { key };
        }
        await activeModels.setOpenRouterKey?.(undefined);
        return { key: "" };
      } catch (err) {
        if (effectiveProvider === "openrouter") {
          return {
            key: "",
            error: `Failed to load stored OpenRouter API key from core: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        return { key: "" };
      }
    }
    if (activeModels.liveSwitchable) {
      await activeModels.setOpenRouterKey?.(undefined);
    }
    return { key: "" };
  })();
  return { rtCfg, activeModels, cfgProvider, effectiveProvider, openRouterSecretPromise };
}
