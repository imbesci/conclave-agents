import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Agent as HttpsAgent } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createK8sCallerCheck, unverifiedJwtExpMs } from "../src/main.ts";

function fakeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig_${Math.random().toString(36).slice(2)}`;
}

describe("K8s TokenReview callerCheck caching and pooling", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function makeSaDir(ca = "CA-V1", token = "sa-token-v1"): string {
    const dir = mkdtempSync(join(tmpdir(), "conclave-k8s-sa-"));
    dirs.push(dir);
    writeFileSync(join(dir, "ca.crt"), ca);
    writeFileSync(join(dir, "token"), `${token}\n`);
    return dir;
  }

  it("caches verified token digests within TTL, respects JWT exp - 1s cap, and never caches rejections", async () => {
    const saDir = makeSaDir();
    let nowMs = 1_700_000_000_000;
    const calls: { token: string; own: string; agent: HttpsAgent }[] = [];

    const check = createK8sCallerCheck({
      saDir,
      allowedCallers: ["edge:conclave-edge-api"],
      cacheTtlMs: 30_000,
      now: () => nowMs,
      reviewFn: async (callerToken, ownToken, agent) => {
        calls.push({ token: callerToken, own: ownToken, agent });
        if (callerToken.startsWith("reject-")) {
          return { status: { authenticated: false } };
        }
        if (callerToken.startsWith("wrong-sa-")) {
          return { status: { authenticated: true, user: { username: "system:serviceaccount:other:rogue" } } };
        }
        if (callerToken.startsWith("boom-")) {
          throw new Error("k8s api unreachable");
        }
        return { status: { authenticated: true, user: { username: "system:serviceaccount:edge:conclave-edge-api" } } };
      },
    });

    // 1. Valid long-lived JWT hits TokenReview once, then serves from cache until 30s TTL expires.
    const longJwt = fakeJwt({ exp: Math.floor((nowMs + 3_600_000) / 1000) });
    expect(await check(`Bearer ${longJwt}`)).toBe(true);
    expect(await check(`Bearer ${longJwt}`)).toBe(true);
    expect(calls).toHaveLength(1);

    nowMs += 29_999;
    expect(await check(`Bearer ${longJwt}`)).toBe(true);
    expect(calls).toHaveLength(1);

    nowMs += 1;
    expect(await check(`Bearer ${longJwt}`)).toBe(true);
    expect(calls).toHaveLength(2);
    // Same persistent keepAlive HttpsAgent reused when ca.crt has not changed.
    expect(calls[0]!.agent).toBe(calls[1]!.agent);

    // 2. Short-lived JWT is strictly capped at exp - 1s (5s remaining -> cached for 4s, not 30s).
    const shortJwt = fakeJwt({ exp: Math.floor((nowMs + 5_000) / 1000) });
    expect(await check(`Bearer ${shortJwt}`)).toBe(true);
    expect(calls).toHaveLength(3);
    nowMs += 3_900;
    expect(await check(`Bearer ${shortJwt}`)).toBe(true);
    expect(calls).toHaveLength(3);
    nowMs += 200; // past exp - 1s
    expect(await check(`Bearer ${shortJwt}`)).toBe(true);
    expect(calls).toHaveLength(4);

    // 3. Rejections (unauthenticated, wrong SA, network error) are NEVER cached.
    for (const bad of ["reject-1", "wrong-sa-1", "boom-1"]) {
      const before = calls.length;
      expect(await check(`Bearer ${bad}`)).toBe(false);
      expect(await check(`Bearer ${bad}`)).toBe(false);
      expect(calls.length - before).toBe(2);
    }
  });

  it("disables caching when cacheTtlMs is 0 and bounds cache size with LRU eviction", async () => {
    const saDir = makeSaDir();
    let reviewCount = 0;
    const okReview = async () => {
      reviewCount += 1;
      return { status: { authenticated: true, user: { username: "system:serviceaccount:edge:conclave-edge-api" } } };
    };

    const uncached = createK8sCallerCheck({
      saDir,
      allowedCallers: ["edge:conclave-edge-api"],
      cacheTtlMs: 0,
      reviewFn: okReview,
    });
    expect(await uncached("Bearer tok-a")).toBe(true);
    expect(await uncached("Bearer tok-a")).toBe(true);
    expect(reviewCount).toBe(2);

    reviewCount = 0;
    const bounded = createK8sCallerCheck({
      saDir,
      allowedCallers: ["edge:conclave-edge-api"],
      cacheTtlMs: 60_000,
      maxCacheEntries: 2,
      reviewFn: okReview,
    });
    expect(await bounded("Bearer tok-1")).toBe(true);
    expect(await bounded("Bearer tok-2")).toBe(true);
    expect(await bounded("Bearer tok-3")).toBe(true); // evicts tok-1
    expect(reviewCount).toBe(3);
    expect(await bounded("Bearer tok-2")).toBe(true); // still cached
    expect(await bounded("Bearer tok-3")).toBe(true); // still cached
    expect(reviewCount).toBe(3);
    expect(await bounded("Bearer tok-1")).toBe(true); // evicted -> re-verified
    expect(reviewCount).toBe(4);
  });

  it("reloads https.Agent when ca.crt changes and refreshes own SA token after 5s TTL", async () => {
    const saDir = makeSaDir("CA-V1", "own-v1");
    let nowMs = 1_700_000_000_000;
    const seen: { own: string; agent: HttpsAgent }[] = [];

    const check = createK8sCallerCheck({
      saDir,
      allowedCallers: ["edge:conclave-edge-api"],
      cacheTtlMs: 0,
      now: () => nowMs,
      reviewFn: async (_tok, own, agent) => {
        seen.push({ own, agent });
        return { status: { authenticated: true, user: { username: "system:serviceaccount:edge:conclave-edge-api" } } };
      },
    });

    await check("Bearer t1");
    // Modify token within 5s TTL: cached SA token still returned without re-reading disk.
    writeFileSync(join(saDir, "token"), "own-v2-longer\n");
    await check("Bearer t2");
    expect(seen[0]!.own).toBe("own-v1");
    expect(seen[1]!.own).toBe("own-v1");
    expect(seen[0]!.agent).toBe(seen[1]!.agent);

    // Advance past 5s SA token TTL and rotate ca.crt -> picks up both new token and new Agent without killing in-flight sockets immediately.
    let oldAgentDestroyed = false;
    const origDestroy = seen[0]!.agent.destroy.bind(seen[0]!.agent);
    seen[0]!.agent.destroy = () => {
      oldAgentDestroyed = true;
      origDestroy();
    };
    nowMs += 5_001;
    writeFileSync(join(saDir, "ca.crt"), "CA-V2-ROTATED-CERT");
    await check("Bearer t3");
    expect(seen[2]!.own).toBe("own-v2-longer");
    expect(seen[2]!.agent).not.toBe(seen[0]!.agent);
    // In-flight requests on the rotated agent are allowed to drain instead of immediately aborted.
    expect(oldAgentDestroyed).toBe(false);
  });

  it("caps cacheTtlMs ceiling at 60s to bound revocation window", async () => {
    const saDir = makeSaDir();
    let nowMs = 1_700_000_000_000;
    let reviews = 0;
    const check = createK8sCallerCheck({
      saDir,
      allowedCallers: ["edge:conclave-edge-api"],
      cacheTtlMs: 300_000, // exceeds 60s max ceiling
      now: () => nowMs,
      reviewFn: async () => {
        reviews += 1;
        return { status: { authenticated: true, user: { username: "system:serviceaccount:edge:conclave-edge-api" } } };
      },
    });

    const longJwt = fakeJwt({ exp: Math.floor((nowMs + 3_600_000) / 1000) });
    expect(await check(`Bearer ${longJwt}`)).toBe(true);
    expect(reviews).toBe(1);
    nowMs += 59_999;
    expect(await check(`Bearer ${longJwt}`)).toBe(true);
    expect(reviews).toBe(1);
    nowMs += 1; // 60_000ms elapsed -> must re-verify even though 300_000ms was requested
    expect(await check(`Bearer ${longJwt}`)).toBe(true);
    expect(reviews).toBe(2);
  });

  it("unverifiedJwtExpMs extracts numeric exp and ignores non-JWTs safely", () => {
    expect(unverifiedJwtExpMs("not-a-jwt")).toBeUndefined();
    expect(unverifiedJwtExpMs("a.!!!.c")).toBeUndefined();
    expect(unverifiedJwtExpMs(fakeJwt({ sub: "x" }))).toBeUndefined();
    expect(unverifiedJwtExpMs(fakeJwt({ exp: 1_800_000_000 }))).toBe(1_800_000_000_000);
  });
});
