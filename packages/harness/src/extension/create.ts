import { toolMatches, type AgentDefinition, agent, AGENTS } from "@conclave/agent-defs";
import { type ToolRegistration, defineExtension } from "@earendil-works/pi-durable";
import type { McpTool } from "../mcp/types.ts";
import { ASK_FULL_NAME } from "../questions/tool.ts";
import { createHooks } from "./assembling/hooks.ts";
import { addPlatformTools, addMemoryTools } from "./assembling/offered-tools.ts";
import { roomContextSection } from "./assembling/room-context.ts";
import { taskContextSection } from "./assembling/task-context.ts";
import { createToolSearch } from "./assembling/tool-search.ts";
import { bridgeTool } from "./bridge/tool.ts";
import { delegateTool } from "./delegate/tool.ts";
import { SUBAGENT } from "./delegate/types.ts";
import type { Deps } from "./dependencies.ts";
import { memoryTools } from "./memory-tools/index.ts";
import { askTool } from "./platform-tools/asking.ts";
import { submitResultTool } from "./platform-tools/submit-result.ts";
import type { ConclaveExtension } from "./types.ts";

export function conclaveExtension(tools: McpTool[], given: Deps): ConclaveExtension {
  const fullNames = new Map<string, string>();
  const searchedBy = new Map<string, string>();
  const deps: Deps = { ...given, fullNames, searchedBy };
  const byName = new Map<string, ToolRegistration>();
  for (const t of tools) byName.set(`${t.server}.${t.name}`, bridgeTool(t, deps));
  addPlatformTools(deps, byName);
  const memToolList = memoryTools(deps);
  const dynamicServerIds = new Set(deps.dynamicServers?.keys() ?? []);

  const patternMatchesAny = (patterns: readonly string[], fullTool: string): boolean =>
    patterns.some((p) => toolMatches(p, fullTool));

  const WORKFLOW_FEATURE_DOMAINS = new Set(["workflow_state", "digest", "events"]);
  const disabledTools = deps.disabledToolPatterns ?? [];
  const toolsFor = (role: string, scope?: readonly string[]): ToolRegistration[] => {
    const def: AgentDefinition = agent(role);
    const exposed = def.directTools ?? def.tools;
    if (exposed.includes("*") && !scope) return [];
    const out = [...byName.entries()]
      .filter(([full]) => {
        if (disabledTools.length && patternMatchesAny(disabledTools, full)) return false;
        const srv = full.split(".")[0]!;
        const roleAllows =
          patternMatchesAny(exposed, full) ||
          (role === "lead" && (dynamicServerIds.has(srv) || WORKFLOW_FEATURE_DOMAINS.has(srv)));
        return roleAllows && (!scope || patternMatchesAny(scope, full));
      })
      .map(([, tool]) => tool);
    const isInteractiveChat = !(deps.resultSchema || deps.isBackground);
    const hasTools = !scope || scope.length > 0;
    addMemoryTools({
      deps,
      memToolList,
      patternMatchesAny,
      disabledTools,
      role,
      scope,
      out,
      isInteractiveChat,
      hasTools,
    });
    const delegateDisabled = disabledTools.length > 0 && patternMatchesAny(disabledTools, "delegate");
    if (def.delegates.includes(SUBAGENT) && (!scope || scope.length) && !delegateDisabled) out.push(delegate);
    return out;
  };
  for (const [full, tool] of byName) fullNames.set(tool.name, full);
  for (const { full, tool } of memToolList) fullNames.set(tool.name, full);
  const domainOf = (tool: string) => fullNames.get(tool)?.split(".")[0];
  const { domainInfo, search } = createToolSearch({ fullNames, searchedBy, deps, disabledTools, domainOf });
  const delegate = delegateTool(deps, toolsFor, fullNames, search);

  const all = new Map<string, ToolRegistration>();
  for (const t of byName.values()) all.set(t.name, t);
  for (const role of Object.keys(AGENTS)) for (const t of toolsFor(role)) all.set(t.name, t);
  for (const { tool } of memToolList) all.set(tool.name, tool);
  if (deps.deferTools) all.set(search.name, search);
  const submitResult = deps.resultSchema ? submitResultTool(deps.resultSchema) : undefined;
  if (submitResult) all.set(submitResult.name, submitResult);
  const ask = askTool(deps);
  all.set(ask.name, ask);

  const { compactionHook, wrapUpHook } = createHooks(deps);

  const extension = defineExtension({
    name: "conclave",
    tools: [...all.values()],
    hooks: [compactionHook, wrapUpHook],
    sections: [taskContextSection(deps, domainOf, domainInfo), roomContextSection(deps)],
  });
  const mayAsk =
    deps.canAsk &&
    !deps.isBackground &&
    !deps.resultSchema &&
    !patternMatchesAny(disabledTools, ASK_FULL_NAME);
  return {
    extension,
    toolsFor,
    search,
    ...(submitResult ? { submitResult } : {}),
    ...(mayAsk ? { ask } : {}),
  };
}
