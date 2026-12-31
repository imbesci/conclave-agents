import { agent, serversOf, toolMatches } from "@conclave/agent-defs";
import { MintDenied } from "../core/errors.ts";
import { type TaskRecord } from "../core/records/tasks.ts";
import { type DynamicServerConfig, type McpTool, BUILTIN_MCP_SERVERS } from "../mcp/types.ts";
import { ServerUnavailable } from "./interruptions.ts";
import type { RunDeps } from "./types.ts";

export const PROBE: Record<string, string> = { sandbox: "sandbox.list_files" };
export async function discover(
  task: TaskRecord,
  deps: RunDeps,
  isBackground: boolean,
  dynamicServers: ReadonlyMap<string, DynamicServerConfig>,
  disabledServers: ReadonlySet<string>,
): Promise<{ tools: McpTool[]; unavailable: string[] }> {
  const root = agent(task.agent_role);
  const roles = [root, ...root.delegates.map(agent)];
  const scopeServers = task.scope.map((p) => p.split(".")[0]!).filter((s) => Boolean(s));
  const candidateServers = [...new Set([...roles.flatMap(serversOf), ...scopeServers])];
  const servers = candidateServers.filter(
    (s) => !disabledServers.has(s) && (dynamicServers.has(s) || Boolean(deps.bridge.servers[s])),
  );
  const tools: McpTool[] = [];
  const unavailable: string[] = [];
  const listed = await Promise.all(
    servers.map(async (server) => {
      const pattern = task.scope.find((p) => p.startsWith(`${server}.`));
      if (!pattern) return undefined;
      const probe = pattern.endsWith(".*") ? (PROBE[server] ?? `${server}.list`) : pattern;
      let mintFailed = false;
      try {
        const found = await deps.bridge.list(
          server,
          async () => {
            try {
              return await deps.core.mint(task.task_id, probe);
            } catch (err) {
              mintFailed = true;
              throw err;
            }
          },
          dynamicServers.get(server),
        );
        return { server, found };
      } catch (err) {
        return { server, err, mintFailed };
      }
    }),
  );
  for (const result of listed) {
    if (!result) continue;
    if ("found" in result) {
      tools.push(...result.found!);
      continue;
    }
    const { server, err, mintFailed } = result;
    if (err instanceof MintDenied) continue;
    if (!mintFailed && !BUILTIN_MCP_SERVERS.has(server)) {
      unavailable.push(server);
      continue;
    }
    if (mintFailed || isBackground || !deps.allowPartialServers) {
      throw new ServerUnavailable(mintFailed ? "broker" : server, err);
    }
    unavailable.push(server);
  }
  return {
    tools: tools.filter((t) => task.scope.some((p) => toolMatches(p, `${t.server}.${t.name}`))),
    unavailable,
  };
}
