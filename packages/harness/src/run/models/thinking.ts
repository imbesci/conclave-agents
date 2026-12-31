import { type ThinkingLevel, isValidThinkingLevel } from "../../models/thinking.ts";
import type { DelegationConfig } from "./delegation-config.ts";

export function thinkingLevelsByRole(cfg: DelegationConfig) {
  const configuredThinking = (role: string): ThinkingLevel | undefined => {
    const byMap = cfg.role_thinking_levels?.[role];
    if (isValidThinkingLevel(byMap)) return byMap;
    const direct =
      role === "lead"
        ? cfg.lead_thinking_level
        : role === "subagent"
          ? cfg.subagent_thinking_level
          : role === "checker"
            ? (cfg.checker_thinking_level ?? cfg.specialist_thinking_level)
            : role === "extractor"
              ? (cfg.extractor_thinking_level ?? cfg.specialist_thinking_level)
              : role === "watcher"
                ? (cfg.watcher_thinking_level ?? cfg.specialist_thinking_level)
                : role === "researcher"
                  ? (cfg.researcher_thinking_level ?? cfg.specialist_thinking_level)
                  : role === "reviewer"
                    ? (cfg.reviewer_thinking_level ?? cfg.specialist_thinking_level)
                    : cfg.specialist_thinking_level;
    return isValidThinkingLevel(direct) ? direct : undefined;
  };
  return configuredThinking;
}
