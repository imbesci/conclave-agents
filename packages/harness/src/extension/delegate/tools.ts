import { toolMatches } from "@conclave/agent-defs";
import { AgentDoc, type AgentState, type ToolRegistration } from "@earendil-works/pi-durable";
import { toolsNamedIn } from "../../tool-search/directory.ts";
import { clipLog } from "../steps/summaries.ts";
import { type Delegation, distinctNames } from "./delegation.ts";
import { toolPattern } from "./prompt.ts";

export type AgentStates = {
  lead: Readonly<AgentState> | undefined;
  previous: Readonly<AgentState> | undefined;
};

export function toolsToPreload(
  { fullNames, args, followUp, notes }: Delegation,
  { lead, previous }: AgentStates,
  childTools: ToolRegistration[],
): ToolRegistration[] {
  const fullName = (tool: ToolRegistration) => fullNames.get(tool.name) ?? tool.name;
  const preload = distinctNames(args.preload_tools).map((name) => {
    const pattern = toolPattern(name, fullNames);
    return { name, tools: childTools.filter((t) => toolMatches(pattern, fullName(t))) };
  });
  const unknown = preload.filter((p) => !p.tools.length).map((p) => p.name);
  if (unknown.length) {
    notes.push(
      `preload_tools was ignored for tools the subagent doesn't have: ${clipLog(unknown.join(", "), 200)}`,
    );
  }
  const deferred = childTools.filter((t) => t.deferred);
  const loaded = new Set([
    ...toolsLoadedBy(followUp ? previous : lead),
    ...preload.flatMap((p) => p.tools.map((t) => t.name)),
    ...toolsNamedIn(
      args.task,
      deferred.map((t) => ({ name: t.name, full: fullName(t) })),
    ),
  ]);
  return deferred.filter((t) => loaded.has(t.name));
}

function toolsLoadedBy(state: Readonly<AgentState> | undefined): readonly string[] {
  return Array.isArray(state?.modelTools) ? state.modelTools : (state?.modelTools?.add ?? []);
}

export async function unavailableTools(delegation: Delegation): Promise<string[]> {
  const { api, context, fullNames, namedTools, progress, followUp } = delegation;
  if (!namedTools.length || progress.childTaskId || followUp) return [];
  const enabled = (await api.snapshot(AgentDoc, api.conversationId, context))?.tools;
  const has = (Array.isArray(enabled) ? enabled : []).map((name) => fullNames.get(name) ?? name);
  if (has.some((tool) => tool.startsWith("sandbox."))) has.push("sandbox.seed_from_parent");
  return namedTools.filter((name) => !has.some((tool) => toolMatches(toolPattern(name, fullNames), tool)));
}

export function addToolsForFiles({ allowedTools, seedPaths, deliverables }: Delegation) {
  if (!allowedTools?.some((p) => p.startsWith("sandbox."))) return;
  const allow = (tool: string) => {
    if (!allowedTools.some((p) => toolMatches(p, tool))) allowedTools.push(tool);
  };
  if (seedPaths.length) allow("sandbox.seed_from_parent");
  if (deliverables.length) allow("sandbox.export");
}
