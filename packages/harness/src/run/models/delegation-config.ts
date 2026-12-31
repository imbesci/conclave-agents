export type DelegationConfig = {
  lead_thinking_level?: unknown;
  subagent_thinking_level?: unknown;
  specialist_thinking_level?: unknown;
  checker_thinking_level?: unknown;
  extractor_thinking_level?: unknown;
  watcher_thinking_level?: unknown;
  researcher_thinking_level?: unknown;
  reviewer_thinking_level?: unknown;
  role_thinking_levels?: Record<string, unknown>;
  max_subagent_turns?: unknown;
  max_concurrent_subagents?: unknown;
  enabled_models?: { provider?: string; id?: string; name?: string; note?: string }[];
};
