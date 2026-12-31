import type { JsonValue } from "@earendil-works/chord/json";
import { type ToolExecutionApi, type ToolRegistration, defineTool } from "@earendil-works/pi-durable";
import { obj, str, opt, num } from "@earendil-works/pi-schema";
import { MAX_LIMIT, DEFAULT_LIMIT, findTools } from "./matching.ts";
import { searchReply } from "./replying.ts";
import { type ToolDomain, type SearchOutcome, TOOL_SEARCH, type Described } from "./types.ts";

type Api = ToolExecutionApi<JsonValue, never>;

export function toolSearchTool(opts: {
  domainOf: (tool: string) => string | undefined;
  domains: (domain: string) => ToolDomain | undefined;
  searchedBy?: (tool: string) => string | undefined;
  onSearch?: (
    api: Api,
    query: string,
    outcome: SearchOutcome,
    context: Parameters<ToolRegistration["execute"]>[2],
  ) => Promise<void>;
}): ToolRegistration {
  const parameters = obj(
    {
      query: str({
        description:
          'What you want to do, in plain English words ("open vendor invoices"), or exact tool names from the list ("store1__get, store1__export"), or a domain\'s name to load its tools ("diagrams")',
      }),
      limit: opt(
        num({
          description: `Most tools to load when searching by words, up to ${MAX_LIMIT}. Default: ${DEFAULT_LIMIT}`,
        }),
      ),
    },
    { open: true },
  );
  return defineTool<typeof parameters, JsonValue, never>({
    name: TOOL_SEARCH,
    description:
      "Load more of your tools. You start with the common ones; the rest, connected services included, are named under <available_tools> and can be called once this has loaded them. Search by what you want to do, by exact tool names, or by domain. Call it before you conclude that something can't be done, and several times in one turn when you need tools for different things.",
    parameters,
    callers: ["model"],
    replay: "safe",
    execute: async ({ query, limit }, api, context) => {
      const { tools, deferred } = await api.agent(context);
      const searched = <T extends Described>(list: readonly T[]) =>
        list.map((t) => ({ ...t, description: opts.searchedBy?.(t.name) ?? t.description }));
      const outcome = findTools(
        query,
        searched(deferred),
        searched(tools),
        opts.domainOf,
        opts.domains,
        limit,
      );
      const known = new Map([...tools, ...deferred].map((t) => [t.name, t.description]));
      const rest = [...new Set(deferred.flatMap((t) => opts.domainOf(t.name) ?? []))].sort().map((name) => ({
        name,
        description: opts.domains(name)?.description || opts.domains(name)?.name || name,
      }));
      await opts.onSearch?.(api as Api, query, outcome, context);
      return {
        output: [{ type: "text", text: searchReply(query, outcome, (n) => known.get(n) ?? "", rest) }],
        details: { loaded: outcome.load, present: outcome.present },
        ...(outcome.load.length ? { control: { addTools: outcome.load } } : {}),
      };
    },
  }) as ToolRegistration;
}
