import { statSync, readFileSync } from "node:fs";
import { Agent as HttpsAgent } from "node:https";
import { SA_TOKEN_CACHE_TTL_MS } from "./token-cache.ts";

type FileStatSig = { mtimeMs: number; size: number; ino: number };
function sameStat(a: FileStatSig, b: FileStatSig): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}
export function createCachedTextFileReader(
  path: string,
  ttlMs = SA_TOKEN_CACHE_TTL_MS,
  now: () => number = Date.now,
): () => string {
  let cached: { value: string; stat: FileStatSig; expiresAt: number } | undefined;
  return () => {
    const ts = now();
    if (cached && ts < cached.expiresAt) return cached.value;
    const st = statSync(path);
    const sig: FileStatSig = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    if (cached && sameStat(cached.stat, sig)) {
      cached.expiresAt = ts + ttlMs;
      return cached.value;
    }
    const value = readFileSync(path, "utf8").trim();
    cached = { value, stat: sig, expiresAt: ts + ttlMs };
    return value;
  };
}
export function createReloadingCaAgent(caPath: string, drainMs = 15000): () => HttpsAgent {
  let cached: { agent: HttpsAgent; stat: FileStatSig } | undefined;
  return () => {
    const st = statSync(caPath);
    const sig: FileStatSig = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    if (cached && sameStat(cached.stat, sig)) return cached.agent;
    const ca = readFileSync(caPath);
    const agent = new HttpsAgent({ keepAlive: true, ca, maxSockets: 16 });
    const prev = cached?.agent;
    cached = { agent, stat: sig };
    if (prev) {
      const t = setTimeout(() => prev.destroy(), drainMs);
      t.unref?.();
    }
    return agent;
  };
}
