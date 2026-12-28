/** What the steps of past runs say of how agents find and use tools. */

export type ToolStep = { rootTaskId: string; taskId: string; role: string; tool: string; status: string; argsPreview?: string; detail?: string };

export type ToolUsage = {
  runs: number;
  searches: number;
  /** Searches by subagents, of `searches`. */
  subagentSearches: number;
  /** Searches that matched nothing: words for which a description or keyword is missing, or a tool that people want. */
  nothingFound: { query: string; times: number }[];
  /** Searches that matched too weakly to load anything, and only named some tools. */
  weak: { query: string; times: number }[];
  /** Tools that searches loaded, how often the run then used them, and how often it didn't. */
  loaded: { tool: string; times: number; used: number }[];
  /** Every tool that was called: how often, how often by a subagent, and how often it failed. */
  called: { tool: string; times: number; bySubagents: number; failed: number }[];
};

const SEARCH = "tool_search";
const by = <T extends { times: number }>(a: T, b: T) => b.times - a.times;

export function toolUsage(steps: readonly ToolStep[]): ToolUsage {
  const usedIn = new Map<string, Set<string>>();
  const called = new Map<string, ToolUsage["called"][number]>();
  for (const s of steps) {
    if (s.tool === SEARCH) continue;
    const used = usedIn.get(s.rootTaskId) ?? new Set<string>();
    usedIn.set(s.rootTaskId, used.add(s.tool));
    const c = called.get(s.tool) ?? { tool: s.tool, times: 0, bySubagents: 0, failed: 0 };
    c.times += 1;
    if (s.taskId !== s.rootTaskId) c.bySubagents += 1;
    if (s.status === "failed") c.failed += 1;
    called.set(s.tool, c);
  }
  const searches = steps.filter((s) => s.tool === SEARCH);
  const missed = { "nothing found": new Map<string, number>(), "only weak matches": new Map<string, number>() };
  const listed = (m: Map<string, number>) => [...m].map(([query, times]) => ({ query, times })).sort(by);
  const loaded = new Map<string, ToolUsage["loaded"][number]>();
  for (const s of searches) {
    const detail = s.detail ?? "";
    if (detail === "nothing found" || detail === "only weak matches") {
      const query = (s.argsPreview ?? "").toLowerCase();
      missed[detail].set(query, (missed[detail].get(query) ?? 0) + 1);
    }
    if (!detail.startsWith("loaded ")) continue;
    for (const tool of detail.slice("loaded ".length).split(", ")) {
      const l = loaded.get(tool) ?? { tool, times: 0, used: 0 };
      l.times += 1;
      if (usedIn.get(s.rootTaskId)?.has(tool)) l.used += 1;
      loaded.set(tool, l);
    }
  }
  return {
    runs: new Set(steps.map((s) => s.rootTaskId)).size,
    searches: searches.length,
    subagentSearches: searches.filter((s) => s.taskId !== s.rootTaskId).length,
    nothingFound: listed(missed["nothing found"]),
    weak: listed(missed["only weak matches"]),
    loaded: [...loaded.values()].sort(by),
    called: [...called.values()].sort(by),
  };
}
