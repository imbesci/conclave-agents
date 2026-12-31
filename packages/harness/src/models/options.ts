import { type Model, type Api } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import type { ThinkingLevel } from "./thinking.ts";
import type { ModelOption } from "./types.ts";

export function modelGroupFromId(id: string): string {
  const prefix = id.split("/")[0]?.toLowerCase() ?? "";
  if (prefix === "anthropic") return "Anthropic";
  if (prefix === "openai") return "OpenAI";
  if (prefix === "google") return "Google";
  if (prefix === "deepseek") return "DeepSeek";
  if (prefix === "meta-llama") return "Meta";
  if (prefix === "x-ai") return "xAI";
  return prefix ? prefix[0]!.toUpperCase() + prefix.slice(1) : "Custom";
}
export function optionFromStaticModel(
  m: Model<Api>,
  displayName?: string,
  group?: string,
  note = "",
): ModelOption {
  const levels = getSupportedThinkingLevels(m) as ThinkingLevel[];
  return {
    id: m.id,
    name: displayName ?? m.name.replace(/^[A-Za-z0-9._-]+:\s*/, ""),
    group: group ?? modelGroupFromId(m.id),
    note,
    reasoning: Boolean(m.reasoning),
    thinking_levels: levels.length ? levels : ["off"],
  };
}
export const DYNAMIC_GEMINI_RE = /^google\/gemini-/i;
export const DYNAMIC_GEMINI_THINKING_LEVEL_MAP = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: null,
} as const;
export const DYNAMIC_GEMINI_THINKING_LEVELS: ThinkingLevel[] = Object.entries(
  DYNAMIC_GEMINI_THINKING_LEVEL_MAP,
)
  .filter(([, mapped]) => mapped !== null)
  .map(([level]) => level) as ThinkingLevel[];
