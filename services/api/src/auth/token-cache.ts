const K8S_TOKEN_CACHE_DEFAULT_TTL_MS = 30000;
export const K8S_TOKEN_CACHE_MAX_TTL_MS = 60000;
export const K8S_TOKEN_CACHE_MAX_ENTRIES = 512;
export const SA_TOKEN_CACHE_TTL_MS = 5000;
export function resolveK8sTokenCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const rawMs = env.CONCLAVE_K8S_TOKEN_CACHE_TTL_MS?.trim();
  if (rawMs !== undefined && rawMs !== "") {
    const parsed = Number(rawMs);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(K8S_TOKEN_CACHE_MAX_TTL_MS, Math.floor(parsed));
    }
  }
  const rawSec = env.CONCLAVE_K8S_TOKEN_CACHE_TTL?.trim();
  if (rawSec !== undefined && rawSec !== "") {
    const parsed = Number(rawSec);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(K8S_TOKEN_CACHE_MAX_TTL_MS, Math.floor(parsed * 1000));
    }
  }
  return K8S_TOKEN_CACHE_DEFAULT_TTL_MS;
}

export function unverifiedJwtExpMs(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {}
  return undefined;
}
