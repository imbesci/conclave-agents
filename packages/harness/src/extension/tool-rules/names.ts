import { createHash } from "node:crypto";

export const COLLECT_TOOL = piToolName("sandbox", "copy_from_subagent");
export const SEED_TOOL = piToolName("sandbox", "seed_from_parent");
export const MEMORY_READ = piToolName("memory", "read");
export const MEMORY_SEARCH = piToolName("memory", "search");
export const MEMORY_REMEMBER = piToolName("memory", "remember");
export const MEMORY_UPDATE = piToolName("memory", "update");
export const MEMORY_REQUEST_REMOVAL = piToolName("memory", "request_removal");
const MEMORY_ALL_NAMES = new Set([
  MEMORY_READ,
  MEMORY_SEARCH,
  MEMORY_REMEMBER,
  MEMORY_UPDATE,
  MEMORY_REQUEST_REMOVAL,
]);
export const MEMORY_WRITE_NAMES = new Set([MEMORY_REMEMBER, MEMORY_UPDATE, MEMORY_REQUEST_REMOVAL]);
export function piToolName(server: string, tool: string): string {
  const safeServer = server.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24);
  const safeTool = tool.replace(/[^A-Za-z0-9_-]/g, "_");
  const raw = `${safeServer}__${safeTool}`;
  if (raw.length <= 64 && safeTool === tool && safeServer === server) {
    return raw;
  }
  const hash = createHash("sha256").update(`${server}.${tool}`).digest("hex").slice(0, 6);
  const maxLeaf = Math.max(1, 64 - safeServer.length - 2 - 7);
  return `${safeServer}__${safeTool.slice(0, maxLeaf)}_${hash}`;
}
