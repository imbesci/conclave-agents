import { type DynamicServerConfig, BUILTIN_MCP_SERVERS } from "./types.ts";

export function resolveMcpCallTimeout(
  server: string,
  timeoutMs?: number,
  override?: DynamicServerConfig,
): number {
  const defaultTimeout = server === "sandbox" ? 960000 : 120000;
  const envTimeout = Number(process.env.CONCLAVE_MCP_TIMEOUT_MS || "0");
  const baseDefault = envTimeout > 0 ? envTimeout : defaultTimeout;
  if (timeoutMs !== undefined) return timeoutMs;
  if (override?.timeoutMs) {
    return BUILTIN_MCP_SERVERS.has(server) ? Math.max(baseDefault, override.timeoutMs) : override.timeoutMs;
  }
  return baseDefault;
}
export const CUSTOM_LIST_TIMEOUT_MS = 8000;
