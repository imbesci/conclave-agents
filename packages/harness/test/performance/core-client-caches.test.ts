import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearProjectedTokenCache,
  CoreClient,
  isProviderAuthError,
  McpBridge,
  MemoryState,
  runHarness,
} from "../../src/index.ts";
import { FakeCore } from "../fakes/core.ts";

describe("CoreClient short TTL caches and projected token cache", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    clearProjectedTokenCache();
    while (cleanups.length) await cleanups.pop()?.();
  });

  it("caches runtimeConfig (with maxAgeMs=0 bypass) and getInternalProviderSecret", async () => {
    let cfgHits = 0;
    let secHits = 0;
    const srv = createServer((req, res) => {
      if (req.url === "/v1/config/runtime") {
        cfgHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model_provider: "bedrock", lead_model: `m-${cfgHits}` }));
        return;
      }
      if (req.url === "/v1/internal/provider-secrets/openrouter") {
        secHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ configured: true, api_key: `sk-${secHits}` }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    const client = new CoreClient({ sessionUrl: url, brokerUrl: url });
    const [r1, r2] = await Promise.all([client.runtimeConfig(), client.runtimeConfig()]);
    const r3 = await client.runtimeConfig();
    expect(cfgHits).toBe(1);
    expect([r1?.lead_model, r2?.lead_model, r3?.lead_model]).toEqual(["m-1", "m-1", "m-1"]);

    const r4 = await client.runtimeConfig(5_000, 0);
    expect(cfgHits).toBe(2);
    expect(r4?.lead_model).toBe("m-2");

    const [s1, s2] = await Promise.all([
      client.getInternalProviderSecret("openrouter"),
      client.getInternalProviderSecret("openrouter"),
    ]);
    const s3 = await client.getInternalProviderSecret("openrouter");
    expect(secHits).toBe(1);
    expect([s1.api_key, s2.api_key, s3.api_key]).toEqual(["sk-1", "sk-1", "sk-1"]);

    client.invalidateProviderSecret("openrouter");
    const s4 = await client.getInternalProviderSecret("openrouter");
    expect(secHits).toBe(2);
    expect(s4.api_key).toBe("sk-2");
  });

  it("isolates per-caller timeouts on singleflight runtimeConfig and getInternalProviderSecret fetches", async () => {
    let cfgHits = 0;
    let secHits = 0;
    const srv = createServer((req, res) => {
      if (req.url === "/v1/config/runtime") {
        cfgHits += 1;
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model_provider: "bedrock", lead_model: `slow-cfg-${cfgHits}` }));
        }, 160);
        return;
      }
      if (req.url === "/v1/internal/provider-secrets/openrouter") {
        secHits += 1;
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ configured: true, api_key: `sk-slow-${secHits}` }));
        }, 160);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    const client = new CoreClient({ sessionUrl: url, brokerUrl: url });

    const [fastCfg, slowCfg] = await Promise.allSettled([
      client.runtimeConfig(50),
      client.runtimeConfig(5_000),
    ]);
    expect(fastCfg.status).toBe("rejected");
    expect(slowCfg.status).toBe("fulfilled");
    if (slowCfg.status === "fulfilled") {
      expect(slowCfg.value?.lead_model).toBe("slow-cfg-1");
    }
    expect(cfgHits).toBe(1);

    const [fastSec, slowSec] = await Promise.allSettled([
      client.getInternalProviderSecret("openrouter", 50),
      client.getInternalProviderSecret("openrouter", 5_000),
    ]);
    expect(fastSec.status).toBe("rejected");
    expect(slowSec.status).toBe("fulfilled");
    if (slowSec.status === "fulfilled") {
      expect(slowSec.value.api_key).toBe("sk-slow-1");
    }
    expect(secHits).toBe(1);
  });

  it("detects provider 401/403 auth errors and invalidates cached OpenRouter secret on 401 model_error", async () => {
    expect(isProviderAuthError("401 No auth credentials found")).toBe(true);
    expect(isProviderAuthError("403 Forbidden")).toBe(true);
    expect(isProviderAuthError("HTTP 401 Unauthorized")).toBe(true);
    expect(isProviderAuthError({ status: 401, message: "bad key" })).toBe(true);
    expect(isProviderAuthError(new Error("OpenRouter error: 403 revoked"))).toBe(true);
    expect(isProviderAuthError("429 Too Many Requests")).toBe(false);
    expect(isProviderAuthError("402 Insufficient credits")).toBe(false);
    expect(isProviderAuthError("500 Internal Server Error")).toBe(false);

    const core = await new FakeCore().start();
    cleanups.push(() => core.stop());
    const harnessDir = mkdtempSync(join(tmpdir(), "conclave-or-auth-"));
    cleanups.push(() => rmSync(harnessDir, { recursive: true, force: true }));

    core.providerSecrets.set("openrouter", "sk-old-rotated");
    core.runtimeConfigOverride = {
      model_provider: "openrouter",
      lead_model: "anthropic/claude-sonnet-4.5",
      enabled_models: [
        { provider: "openrouter", id: "anthropic/claude-sonnet-4.5", name: "Sonnet", note: "" },
      ],
      model_pools: {
        openrouter: [{ id: "anthropic/claude-sonnet-4.5", name: "Sonnet", note: "" }],
        bedrock: [],
      },
    };
    const coreClient = new CoreClient({ sessionUrl: core.url, brokerUrl: core.url });

    expect((await coreClient.getInternalProviderSecret("openrouter")).api_key).toBe("sk-old-rotated");
    core.providerSecrets.set("openrouter", "sk-new-rotated");
    expect((await coreClient.getInternalProviderSecret("openrouter")).api_key).toBe("sk-old-rotated");

    const faux = fauxProvider({
      provider: "openrouter",
      models: [{ id: "anthropic/claude-sonnet-4.5", reasoning: false }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      (() => ({
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "openrouter",
        model: "anthropic/claude-sonnet-4.5",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "error",
        errorMessage: "401 No auth credentials found",
        timestamp: Date.now(),
      })) as never,
    ]);
    const state = new MemoryState();
    const task = core.root("lead", "space-or");
    let hydratedKey: string | undefined;
    const outcome = await runHarness(
      { rootTaskId: task.task_id, prompt: "Hi", workflowId: "wf-or-401" },
      {
        core: coreClient,
        bridge: new McpBridge({}),
        models: {
          models,
          model: { provider: "openrouter", modelId: "anthropic/claude-sonnet-4.5" },
          specialistModel: { provider: "openrouter", modelId: "anthropic/claude-sonnet-4.5" },
          faux,
          liveSwitchable: true,
          setOpenRouterKey: async (k) => {
            hydratedKey = k;
          },
          ensureOpenRouterModel: (id) => models.getModel("openrouter", id),
        },
        leases: state,
        parks: state,
        steps: state,
        steers: state,
        harnessDir,
      },
    );
    expect(hydratedKey).toBe("sk-old-rotated");
    expect(outcome).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("refused the saved key"),
    });
    expect((await coreClient.getInternalProviderSecret("openrouter")).api_key).toBe("sk-new-rotated");
  });

  it("caches projected K8s token file within 5s TTL", () => {
    const dir = mkdtempSync(join(tmpdir(), "conclave-proj-tok-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const tokFile = join(dir, "token");
    writeFileSync(tokFile, "jwt-v1\n");

    const prevAuth = process.env.CONCLAVE_SERVICE_AUTH;
    const prevPath = process.env.CONCLAVE_PROJECTED_TOKEN;
    process.env.CONCLAVE_SERVICE_AUTH = "k8s";
    process.env.CONCLAVE_PROJECTED_TOKEN = tokFile;
    clearProjectedTokenCache();
    try {
      const client = new CoreClient({ sessionUrl: "http://127.0.0.1:1", brokerUrl: "http://127.0.0.1:1" });
      expect(client.headers().authorization).toBe("Bearer jwt-v1");
      writeFileSync(tokFile, "jwt-v2-changed\n");
      expect(client.headers().authorization).toBe("Bearer jwt-v1");
      clearProjectedTokenCache();
      expect(client.headers().authorization).toBe("Bearer jwt-v2-changed");
    } finally {
      if (prevAuth === undefined) delete process.env.CONCLAVE_SERVICE_AUTH;
      else process.env.CONCLAVE_SERVICE_AUTH = prevAuth;
      if (prevPath === undefined) delete process.env.CONCLAVE_PROJECTED_TOKEN;
      else process.env.CONCLAVE_PROJECTED_TOKEN = prevPath;
    }
  });
});
