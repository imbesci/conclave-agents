import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { CoreClient } from "../core/client/client.ts";
import { isProviderAuthError } from "../models/failures.ts";
import { createLogger } from "../observability/logging.ts";
import { startSpan } from "../observability/spans.ts";
import { resolveTitleModel } from "./model.ts";
import type { SessionTitleInput, SessionTitleDeps, SessionTitleOutcome } from "./types.ts";
import { cleanGeneratedTitle } from "./cleaning.ts";
import { buildTitleUserMessage, TITLE_SYSTEM_PROMPT } from "./prompt.ts";
import { otelTelemetry } from "../observability/pi-telemetry.ts";
import type { ConclaveModels } from "../models/types.ts";

export const titleLog = createLogger("conclave.agents.session_title");
export const DEFAULT_TIMEOUT_MS = 15000;
export const CORE_CALL_TIMEOUT_MS = 5000;
export const MAX_TITLE_OUTPUT_TOKENS = 256;
export const MAX_REASONING_TITLE_OUTPUT_TOKENS = 1024;
type AskForTitleOptions = {
  input: SessionTitleInput;
  deps: SessionTitleDeps;
  prompt: string;
  activeModels: ConclaveModels;
  rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
  effectiveProvider: string;
};

async function askForTitle({
  input,
  deps,
  prompt,
  activeModels,
  rtCfg,
  effectiveProvider,
}: AskForTitleOptions): Promise<SessionTitleOutcome> {
  if (effectiveProvider === "conclave-scripted" && activeModels.liveSwitchable) {
    return { status: "skipped", reason: "scripted" };
  }

  if (effectiveProvider === "openrouter") {
    let storedKey = "";
    if (activeModels.liveSwitchable && rtCfg?.openrouter_secret_stored) {
      const sec = await deps.core.getInternalProviderSecret("openrouter", CORE_CALL_TIMEOUT_MS);
      if (sec.configured && sec.api_key.trim()) {
        storedKey = sec.api_key.trim();
        await activeModels.setOpenRouterKey?.(storedKey);
      } else {
        await activeModels.setOpenRouterKey?.(undefined);
      }
    } else if (activeModels.liveSwitchable) {
      await activeModels.setOpenRouterKey?.(undefined);
    }
    if (!storedKey && !(process.env.OPENROUTER_API_KEY?.trim() || "")) {
      return { status: "skipped", reason: "no_openrouter_key" };
    }
  }

  const model = resolveTitleModel(activeModels, effectiveProvider, rtCfg, input.modelId);
  if (!model) return { status: "skipped", reason: "no_model" };

  const minReasoning = model.reasoning ? clampThinkingLevel(model, "off") : "off";
  const desiredMaxTokens =
    minReasoning !== "off" ? MAX_REASONING_TITLE_OUTPUT_TOKENS : MAX_TITLE_OUTPUT_TOKENS;
  const maxTokens = model.maxTokens > 0 ? Math.min(desiredMaxTokens, model.maxTokens) : desiredMaxTokens;

  const timeoutSignal = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeoutSignal]) : timeoutSignal;
  const now = Date.now();
  const message = await startSpan(
    "session.auto_title",
    {
      domain: { task_id: input.rootTaskId, root_task_id: input.rootTaskId },
      attributes: { "conclave.task_id": input.rootTaskId, "gen_ai.request.model": model.id },
    },
    () =>
      otelTelemetry().startSpan(
        { name: "session.auto_title.llm", attributes: { "conclave.task_id": input.rootTaskId } },
        (telSpan) =>
          activeModels.models.completeSimple(
            model,
            {
              messages: [
                { role: "system", content: TITLE_SYSTEM_PROMPT, timestamp: now },
                {
                  role: "user",
                  content: [{ type: "text", text: buildTitleUserMessage(prompt) }],
                  timestamp: now,
                },
              ],
            },
            {
              maxTokens,
              ...(minReasoning !== "off" ? { reasoning: minReasoning } : {}),
              telemetry: telSpan,
              signal,
            },
          ),
      ),
  );

  if (message.stopReason !== "stop") {
    if (
      model.provider === "openrouter" &&
      message.stopReason === "error" &&
      isProviderAuthError((message as { errorMessage?: unknown }).errorMessage)
    ) {
      deps.core.invalidateProviderSecret?.("openrouter");
    }
    return { status: "skipped", reason: message.stopReason };
  }
  const rawText = message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
  const title = cleanGeneratedTitle(rawText);
  if (!title) return { status: "skipped", reason: "empty_title" };

  const applied = await deps.core.setAutoTitle(input.rootTaskId, title, CORE_CALL_TIMEOUT_MS);
  return applied.updated
    ? { status: "updated", title: applied.name }
    : { status: "unchanged", title: applied.name };
}

export async function generateSessionTitle(
  input: SessionTitleInput,
  deps: SessionTitleDeps,
): Promise<SessionTitleOutcome> {
  const prompt = input.prompt.trim();
  if (!prompt) return { status: "skipped", reason: "empty_prompt" };

  let effectiveProviderForCatch = "";
  try {
    const activeModels = deps.models.forActivation ? deps.models.forActivation() : deps.models;
    let rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
    try {
      rtCfg = await deps.core.runtimeConfig(CORE_CALL_TIMEOUT_MS);
    } catch {
      rtCfg = undefined;
    }
    if (activeModels.liveSwitchable && !rtCfg) {
      return { status: "skipped", reason: "runtime_config_unavailable" };
    }

    const cfgProvider = rtCfg?.model_provider?.trim() ?? "";
    const effectiveProvider =
      activeModels.liveSwitchable && cfgProvider
        ? cfgProvider === "bedrock"
          ? "amazon-bedrock"
          : cfgProvider === "openrouter"
            ? "openrouter"
            : "conclave-scripted"
        : activeModels.model.provider;
    effectiveProviderForCatch = effectiveProvider;

    return await askForTitle({ input, deps, prompt, activeModels, rtCfg, effectiveProvider });
  } catch (err) {
    if (effectiveProviderForCatch === "openrouter" && isProviderAuthError(err)) {
      deps.core.invalidateProviderSecret?.("openrouter");
    }
    titleLog.warn(`session title generation skipped for ${input.rootTaskId}`, {
      event: "session_title.skipped",
      fields: { task_id: input.rootTaskId },
      error: err,
    });
    return { status: "skipped", reason: "error" };
  }
}
