import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { mcpLog } from "./log.ts";
import { type DynamicServerConfig, BUILTIN_MCP_SERVERS } from "./types.ts";

const MAX_SERVER_TOOLS = 500;
const MAX_LIST_PAGES = 50;

export async function listAllTools(client: Client, server: string, timeoutMs?: number) {
  type Tools = Awaited<ReturnType<Client["listTools"]>>["tools"];
  const tools: Tools = [];
  const deadline = timeoutMs ? Date.now() + timeoutMs : undefined;
  const asked = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES && tools.length < MAX_SERVER_TOOLS; page++) {
    const left = deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
    const res = await client.listTools(cursor ? { cursor } : undefined, left ? { timeout: left } : undefined);
    tools.push(...res.tools);
    cursor = res.nextCursor;
    if (!cursor || asked.has(cursor)) return tools.slice(0, MAX_SERVER_TOOLS);
    asked.add(cursor);
  }
  mcpLog.warn(
    `conclave-harness: ${server} lists more than ${MAX_SERVER_TOOLS} tools or ${MAX_LIST_PAGES} pages; the rest are left out`,
    {
      event: "mcp.tools_truncated",
      fields: { server },
    },
  );
  return tools.slice(0, MAX_SERVER_TOOLS);
}
export function normalizeReadOnlyAllowlist(server: string, raw?: string[]): Set<string> | null {
  if (raw === undefined) return null;
  const out = new Set<string>();
  const prefix = `${server}.`;
  for (const item of raw) {
    const clean = item.trim();
    if (!clean || clean === "*" || clean.includes("*")) continue;
    if (clean.startsWith(prefix)) {
      out.add(clean.slice(prefix.length));
    } else if (!clean.includes(".")) {
      out.add(clean);
    }
  }
  return out;
}

export function isCustomToolAllowed(
  server: string,
  toolName: string,
  override: DynamicServerConfig | undefined,
  isMultiOAuth: boolean,
): boolean {
  if (BUILTIN_MCP_SERVERS.has(server)) return true;
  const allowlist = normalizeReadOnlyAllowlist(server, override?.readOnlyTools);
  if (isMultiOAuth) {
    if (!allowlist || allowlist.size === 0) return false;
    return allowlist.has(toolName);
  }
  if (override?.accessMode === "read_only" && allowlist !== null && allowlist.size > 0) {
    return allowlist.has(toolName);
  }
  return true;
}
