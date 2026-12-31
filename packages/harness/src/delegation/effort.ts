import { type Model, type Api, getSupportedThinkingLevels, clampThinkingLevel } from "@earendil-works/pi-ai";
import { type ThinkingLevel, THINKING_LEVELS } from "../models/thinking.ts";

export type PoolModel = { provider: string; id: string; name: string; note: string };

export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";
export const BACKGROUND_ROLE_DEFAULT_THINKING: Readonly<Record<string, ThinkingLevel>> = {
  checker: "low",
  extractor: "low",
  watcher: "low",
};

export function defaultThinkingForRole(role: string): ThinkingLevel {
  return BACKGROUND_ROLE_DEFAULT_THINKING[role] ?? DEFAULT_THINKING_LEVEL;
}

export const MAX_SUBAGENT_TURNS = 40;

export type SubagentSize = "small" | "medium" | "large";

export function turnsFor(size: SubagentSize | undefined, medium: number, cap?: number): number {
  const most =
    typeof cap === "number" && Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : MAX_SUBAGENT_TURNS;
  const wanted = size === "small" ? 12 : size === "large" ? most : medium;
  return Math.min(wanted, most);
}

export function resolveEffort(
  model: Model<Api>,
  wanted: ThinkingLevel,
  person?: ThinkingLevel,
): ThinkingLevel {
  const rank = (level: ThinkingLevel) => THINKING_LEVELS.indexOf(level);
  const highest = (getSupportedThinkingLevels(model) as ThinkingLevel[]).at(-1) ?? "off";
  const ceiling = person ? (clampThinkingLevel(model, person) as ThinkingLevel) : highest;
  const level = clampThinkingLevel(model, wanted) as ThinkingLevel;
  return rank(level) > rank(ceiling) ? ceiling : level;
}
