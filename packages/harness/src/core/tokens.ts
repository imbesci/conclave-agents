import { statSync, readFileSync } from "node:fs";

export const PROJECTED_TOKEN_TTL_MS = 5000;
let projectedTokenCache:
  { path: string; token: string; mtimeMs: number; size: number; ino: number; expiresAt: number } | undefined;

export function clearProjectedTokenCache(): void {
  projectedTokenCache = undefined;
}
function readProjectedToken(tokenPath: string): string {
  const now = Date.now();
  if (projectedTokenCache && projectedTokenCache.path === tokenPath && now < projectedTokenCache.expiresAt) {
    return projectedTokenCache.token;
  }
  const st = statSync(tokenPath);
  if (
    projectedTokenCache &&
    projectedTokenCache.path === tokenPath &&
    projectedTokenCache.mtimeMs === st.mtimeMs &&
    projectedTokenCache.size === st.size &&
    projectedTokenCache.ino === st.ino
  ) {
    projectedTokenCache.expiresAt = now + PROJECTED_TOKEN_TTL_MS;
    return projectedTokenCache.token;
  }
  const token = readFileSync(tokenPath, "utf8").trim();
  projectedTokenCache = {
    path: tokenPath,
    token,
    mtimeMs: st.mtimeMs,
    size: st.size,
    ino: st.ino,
    expiresAt: now + PROJECTED_TOKEN_TTL_MS,
  };
  return token;
}
export function serviceHeaders(service: string): Record<string, string> {
  const token =
    process.env.CONCLAVE_SERVICE_AUTH === "k8s"
      ? readProjectedToken(process.env.CONCLAVE_PROJECTED_TOKEN ?? "/var/run/secrets/conclave/token")
      : (process.env.CONCLAVE_SERVICE_TOKEN ?? "dev-service-token");
  return { authorization: `Bearer ${token}`, "x-conclave-service": service };
}
