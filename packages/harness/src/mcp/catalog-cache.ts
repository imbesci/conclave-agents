import type { McpTool } from "./types.ts";

export type CacheEntry = {
  tools: McpTool[];
  fetchedAt: number;
  url: string;
  version: number;
};

export type FailureEntry = {
  failedAt: number;
  url: string;
  version: number;
  error: string;
};

export const DEFAULT_CATALOG_TTL_MS = Number(process.env.CONCLAVE_MCP_CATALOG_TTL_MS ?? 60000);
export const DEFAULT_BUILTIN_CATALOG_TTL_MS = Number(
  process.env.CONCLAVE_MCP_BUILTIN_CATALOG_TTL_MS ?? process.env.CONCLAVE_MCP_CATALOG_TTL_MS ?? 300000,
);
export const DEFAULT_NEGATIVE_TTL_MS = Number(process.env.CONCLAVE_MCP_NEGATIVE_TTL_MS ?? 30000);
export const DEFAULT_SESSION_REQUIRED_TTL_MS = Number(
  process.env.CONCLAVE_MCP_SESSION_REQUIRED_TTL_MS ?? 5 * 60000,
);
const MAX_CACHE_ENTRIES = 256;
export const MCP_STATELESS_PROTOCOL_VERSION = "2025-03-26";

export function pruneMap<T>(
  map: Map<string, T>,
  isExpired: (entry: T, now: number) => boolean,
  maxSize = MAX_CACHE_ENTRIES,
): void {
  const now = Date.now();
  for (const [k, v] of map) {
    if (isExpired(v, now)) map.delete(k);
  }
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
