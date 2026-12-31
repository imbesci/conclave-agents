import { toolSearchTool } from "../../tool-search/tool.ts";
import { type ToolDomain, TOOL_SEARCH } from "../../tool-search/types.ts";
import { BUILTIN_MCP_SERVERS } from "../../mcp/types.ts";
import type { Deps } from "../dependencies.ts";
import { tracer, reportStep } from "../steps/recording.ts";
import { clipLog } from "../steps/summaries.ts";
import { ConclaveTask } from "../task-documents.ts";
import { builtinDomain } from "../tool-rules/domains.ts";

export function createToolSearch({
  fullNames,
  searchedBy,
  deps,
  disabledTools,
  domainOf,
}: {
  fullNames: Map<string, string>;
  searchedBy: Map<string, string>;
  deps: Deps;
  disabledTools: readonly string[];
  domainOf: (tool: string) => string | undefined;
}) {
  const domainInfo = (domain: string): ToolDomain | undefined => {
    const meta = deps.connectorMeta?.get(domain);
    const builtin = builtinDomain(domain, disabledTools);
    if (!meta && !builtin) return undefined;
    const name = meta?.display_name?.trim() ?? "";
    return {
      description: (meta?.description?.trim() || builtin?.description) ?? "",
      ...(name &&
      !BUILTIN_MCP_SERVERS.has(domain) &&
      name.toLowerCase().replace(/[^a-z0-9]/g, "") !== domain.replace(/[^a-z0-9]/g, "")
        ? { name }
        : {}),
      ...(builtin?.keywords ? { keywords: builtin.keywords } : {}),
      ...(builtin?.not ? { not: builtin.not } : {}),
      ...(meta?.instructions?.trim() ? { instructions: meta.instructions.trim() } : {}),
      ...(meta?.access_mode === "read_write" ? { tag: " [read/write, approval-gated]" } : {}),
    };
  };
  const search = toolSearchTool({
    domainOf,
    searchedBy: (tool) => searchedBy.get(tool),
    domains: domainInfo,
    onSearch: async (api, query, outcome, context) => {
      const task = await api.snapshot(ConclaveTask, api.conversationId, context);
      if (!task?.taskId) return;
      const { load, present, more } = outcome;
      const nothing = !load.length && !present.length && !more.length;
      await tracer.startActiveSpan(`execute_tool ${TOOL_SEARCH}`, async (span) => {
        span.setAttributes({
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": TOOL_SEARCH,
          "conclave.task_id": task.taskId,
          "conclave.role": task.role,
          "conclave.space_id": task.spaceId,
          "conclave.tool_search.loaded": load,
          "conclave.tool_search.present": present,
          "conclave.tool_search.nothing_found": nothing,
        });
        span.end();
      });
      const at = new Date(api.now()).toISOString();
      const names = (list: string[]) => {
        const out: string[] = [];
        for (const n of list.map((n) => fullNames.get(n) ?? n))
          if ([...out, n].join(", ").length < 760) out.push(n);
        return out.join(", ");
      };
      const detail = load.length
        ? `loaded ${names(load)}`
        : present.length
          ? `already there: ${names(present)}`
          : more.length
            ? "only weak matches"
            : "nothing found";
      await reportStep(
        deps,
        task,
        {
          stepId: `${task.rootTaskId || task.taskId}:${String(api.taskId)}`,
          tool: TOOL_SEARCH,
          label: "Look for tools",
          replaySafe: true,
          argsPreview: clipLog(query, 200),
          startedAt: at,
        },
        "done",
        { detail: clipLog(detail, 800) },
      ).saved;
    },
  });
  return { domainInfo, search };
}
