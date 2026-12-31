import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CoreClient } from "../core/client/client.ts";
import { baseModelOf } from "../models/pool.ts";
import { type ConclaveModels } from "../models/types.ts";
import { isOpenRouterModelId } from "../models/ids.ts";
import type { ModelChoice } from "./state.ts";
import type { RunInput, RunOutcome } from "./types.ts";

type PersistedJournalState = {
  hasMain: boolean;
  openrouter: string[];
  bedrock: string[];
};
const DOC_SIDECAR_RE = /^doc-\d+\.jsonl$/;
const PROVIDER_FIRST_RE = /"provider"\s*:\s*"(openrouter|amazon-bedrock)"\s*,\s*"modelId"\s*:\s*"([^"]+)"/g;
const MODEL_FIRST_RE = /"modelId"\s*:\s*"([^"]+)"\s*,\s*"provider"\s*:\s*"(openrouter|amazon-bedrock)"/g;
export async function readPersistedJournalState(dir: string): Promise<PersistedJournalState> {
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return { hasMain: false, openrouter: [], bedrock: [] };
  }
  const hasMain = files.includes("main.jsonl");
  const docFiles = files.filter((f) => DOC_SIDECAR_RE.test(f));
  if (!docFiles.length) return { hasMain, openrouter: [], bedrock: [] };

  const openrouter = new Set<string>();
  const bedrock = new Set<string>();
  const contents = await Promise.all(
    docFiles.map((file) => readFile(join(dir, file), "utf8").catch(() => "")),
  );
  for (const raw of contents) {
    if (!raw || (!raw.includes("openrouter") && !raw.includes("amazon-bedrock"))) continue;
    for (const m of raw.matchAll(PROVIDER_FIRST_RE)) {
      if (m[1] === "openrouter") openrouter.add(m[2]!);
      else bedrock.add(m[2]!);
    }
    for (const m of raw.matchAll(MODEL_FIRST_RE)) {
      if (m[2] === "openrouter") openrouter.add(m[1]!);
      else bedrock.add(m[1]!);
    }
  }
  return { hasMain, openrouter: [...openrouter], bedrock: [...bedrock] };
}

export async function prepareResume({
  input,
  dir,
  rtCfg,
  activeModels,
  effectiveProvider,
  resolvedOpenRouterKey,
  choice,
  releaseEarly,
}: {
  input: RunInput;
  dir: string;
  rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>;
  activeModels: ConclaveModels;
  effectiveProvider: string;
  resolvedOpenRouterKey: string;
  choice: ModelChoice;
  releaseEarly: () => Promise<void>;
}): Promise<RunOutcome | undefined> {
  const journalState = await readPersistedJournalState(dir);
  const persistedOR = journalState.openrouter;
  const isResume = Boolean(input.decisions?.length) || journalState.hasMain;

  for (const mid of persistedOR) {
    activeModels.ensureOpenRouterModel?.(mid, true);
  }
  for (const mid of journalState.bedrock) {
    activeModels.ensureBedrockModel?.(mid, baseModelOf(mid, rtCfg));
  }
  if (isResume && input.modelId?.trim() && isOpenRouterModelId(input.modelId.trim())) {
    activeModels.ensureOpenRouterModel?.(input.modelId.trim(), true);
  }

  const resumeUsesOpenRouter = !isResume || persistedOR.length > 0;
  if (effectiveProvider === "openrouter" && resumeUsesOpenRouter) {
    const envKey = process.env.OPENROUTER_API_KEY?.trim() || "";
    if (!resolvedOpenRouterKey && !envKey) {
      await releaseEarly();
      return {
        kind: "failed",
        reason:
          "OpenRouter is selected as the model provider, but no OpenRouter API key is configured. Add a key in Admin -> Platform or set OPENROUTER_API_KEY.",
      };
    }
  }

  if (choice.invalidModelReason && !isResume) {
    await releaseEarly();
    return { kind: "failed", reason: choice.invalidModelReason };
  }
  return undefined;
}
