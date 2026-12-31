import { type Model, type Api, clampThinkingLevel } from "@earendil-works/pi-ai";
import type { CoreClient } from "../../core/client/client.ts";
import { parseExtractedMemories } from "./parsing.ts";
import type { MemoryExtractInput, MemoryExtractDeps, MemoryExtractOutcome } from "./types.ts";
import { resolveTitleModel } from "../../session-title/model.ts";
import { EXTRACTOR_SYSTEM_PROMPT, buildExtractorUserMessage } from "./prompt.ts";

export const DEFAULT_TIMEOUT_MS = 18000;
export const CORE_CALL_TIMEOUT_MS = 6000;
export const MAX_OUTPUT_TOKENS = 1024;
export const MAX_REASONING_OUTPUT_TOKENS = 2048;
async function askForMemories(input: MemoryExtractInput, deps: MemoryExtractDeps) {
  const activeModels = deps.models.forActivation ? deps.models.forActivation() : deps.models;
  let rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
  try {
    rtCfg = await deps.core.runtimeConfig(CORE_CALL_TIMEOUT_MS);
  } catch {
    rtCfg = undefined;
  }
  if (activeModels.liveSwitchable && !rtCfg) {
    return {
      outcome: { status: "skipped", reason: "runtime_config_unavailable" } satisfies MemoryExtractOutcome,
    };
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

  if (effectiveProvider === "conclave-scripted" && activeModels.liveSwitchable) {
    return { outcome: { status: "skipped", reason: "scripted" } satisfies MemoryExtractOutcome };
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
      return { outcome: { status: "skipped", reason: "no_openrouter_key" } satisfies MemoryExtractOutcome };
    }
  }

  const model: Model<Api> | undefined = resolveTitleModel(
    activeModels,
    effectiveProvider,
    rtCfg,
    input.modelId,
  );
  if (!model) return { outcome: { status: "skipped", reason: "no_model" } satisfies MemoryExtractOutcome };

  const minReasoning = model.reasoning ? clampThinkingLevel(model, "off") : "off";
  const desiredMax = minReasoning !== "off" ? MAX_REASONING_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS;
  const maxTokens = model.maxTokens > 0 ? Math.min(desiredMax, model.maxTokens) : desiredMax;

  const timeoutSignal = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeoutSignal]) : timeoutSignal;
  const now = Date.now();
  const message = await activeModels.models.completeSimple(
    model,
    {
      messages: [
        { role: "system", content: EXTRACTOR_SYSTEM_PROMPT, timestamp: now },
        {
          role: "user",
          content: [{ type: "text", text: buildExtractorUserMessage(input) }],
          timestamp: now,
        },
      ],
    },
    {
      maxTokens,
      ...(minReasoning !== "off" ? { reasoning: minReasoning } : {}),
      signal,
    },
  );
  if (message.stopReason !== "stop") {
    return { outcome: { status: "skipped", reason: message.stopReason } satisfies MemoryExtractOutcome };
  }
  const rawText = message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
  return { rawText };
}

export async function extractTurnMemories(
  input: MemoryExtractInput,
  deps: MemoryExtractDeps,
): Promise<MemoryExtractOutcome> {
  const hasText = Boolean(input.userText.trim()) || Boolean(input.steers?.some((s) => s.text.trim()));
  if (!hasText) return { status: "skipped", reason: "empty_input" };

  try {
    const reply = await askForMemories(input, deps);
    if (reply.outcome) return reply.outcome;
    const { rawText } = reply;
    const items = parseExtractedMemories(rawText, {
      sourceMessageId: input.sourceMessageId,
      sourceSteerId: input.steerId,
      userText: input.userText,
      steers: input.steers,
    });
    if (!items.length) {
      return { status: "extracted", saved: 0, skipped: 0 };
    }
    const res = await deps.core.ingestExtractedMemories(
      input.rootTaskId,
      items,
      input.extractKey,
      CORE_CALL_TIMEOUT_MS,
    );
    return { status: "extracted", saved: res.saved.length, skipped: res.skipped };
  } catch (err) {
    console.warn(
      `memory extraction skipped for ${input.rootTaskId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return { status: "skipped", reason: "error" };
  }
}
