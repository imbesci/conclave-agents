import { createHash } from "node:crypto";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { createReloadingCaAgent, createCachedTextFileReader } from "./cached-files.ts";
import {
  K8S_TOKEN_CACHE_MAX_TTL_MS,
  resolveK8sTokenCacheTtlMs,
  K8S_TOKEN_CACHE_MAX_ENTRIES,
  SA_TOKEN_CACHE_TTL_MS,
  unverifiedJwtExpMs,
} from "./token-cache.ts";

function k8sTokenReview(
  host: string,
  port: number,
  agent: HttpsAgent,
  ownToken: string,
  callerToken: string,
): Promise<any> {
  const body = JSON.stringify({
    apiVersion: "authentication.k8s.io/v1",
    kind: "TokenReview",
    spec: { token: callerToken, audiences: ["conclave-internal"] },
  });
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: host,
        port,
        path: "/apis/authentication.k8s.io/v1/tokenreviews",
        method: "POST",
        agent,
        headers: {
          authorization: `Bearer ${ownToken}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        timeout: 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("TokenReview timed out")));
    req.write(body);
    req.end();
  });
}

export type K8sCallerCheckOptions = {
  host?: string;
  port?: number;
  saDir?: string;
  allowedCallers?: Iterable<string>;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
  reviewFn?: (
    callerToken: string,
    ownToken: string,
    agent: HttpsAgent,
  ) => Promise<{
    status?: { authenticated?: boolean; user?: { username?: string } };
  }>;
};

export function createK8sCallerCheck(
  opts: K8sCallerCheckOptions = {},
): (header: string | undefined) => Promise<boolean> {
  const host = opts.host ?? process.env.KUBERNETES_SERVICE_HOST!;
  const port = opts.port ?? Number(process.env.KUBERNETES_SERVICE_PORT ?? "443");
  const saDir = opts.saDir ?? "/var/run/secrets/kubernetes.io/serviceaccount";
  const now = opts.now ?? Date.now;
  const ttlMs =
    opts.cacheTtlMs !== undefined
      ? Math.max(0, Math.min(K8S_TOKEN_CACHE_MAX_TTL_MS, Math.floor(opts.cacheTtlMs)))
      : resolveK8sTokenCacheTtlMs();
  const maxEntries = Math.max(1, opts.maxCacheEntries ?? K8S_TOKEN_CACHE_MAX_ENTRIES);
  const getAgent = createReloadingCaAgent(`${saDir}/ca.crt`);
  const getOwnToken = createCachedTextFileReader(`${saDir}/token`, SA_TOKEN_CACHE_TTL_MS, now);
  const allowed = new Set(
    opts.allowedCallers ??
      (process.env.CONCLAVE_ALLOWED_CALLERS ?? "edge:conclave-edge-api")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
  );
  const doReview =
    opts.reviewFn ??
    ((callerToken: string, ownToken: string, agent: HttpsAgent) =>
      k8sTokenReview(host, port, agent, ownToken, callerToken) as Promise<{
        status?: { authenticated?: boolean; user?: { username?: string } };
      }>);

  const cache = new Map<string, number>();

  return async (h) => {
    if (!h?.startsWith("Bearer ")) return false;
    const callerToken = h.slice(7);
    if (!callerToken) return false;

    const ts = now();
    let digest: string | undefined;
    if (ttlMs > 0) {
      digest = createHash("sha256").update(callerToken).digest("hex");
      const cachedExpiry = cache.get(digest);
      if (cachedExpiry !== undefined) {
        if (cachedExpiry > ts) {
          cache.delete(digest);
          cache.set(digest, cachedExpiry);
          return true;
        }
        cache.delete(digest);
      }
    }

    try {
      const review = await doReview(callerToken, getOwnToken(), getAgent());
      const user = review.status?.user?.username ?? "";
      const [, , ns, sa] = user.split(":");
      const ok = Boolean(review.status?.authenticated) && allowed.has(`${ns}:${sa}`);
      if (!ok) return false;

      if (ttlMs > 0 && digest) {
        const after = now();
        const jwtExpMs = unverifiedJwtExpMs(callerToken);
        const jwtCapMs = jwtExpMs !== undefined ? jwtExpMs - 1000 : Infinity;
        const expiresAt = Math.min(after + ttlMs, jwtCapMs);
        if (expiresAt > after) {
          for (const [k, exp] of cache) {
            if (exp <= after) cache.delete(k);
          }
          while (cache.size >= maxEntries) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
          cache.set(digest, expiresAt);
        }
      }
      return true;
    } catch {
      return false;
    }
  };
}
