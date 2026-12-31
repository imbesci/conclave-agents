import type { AddressInfo } from "node:net";

import type { Client } from "@temporalio/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { launchOnce } from "../src/loops/launching.ts";
import { createApi } from "../src/http/server.ts";
import { CoreClient } from "../../../packages/harness/src/core/client/client.ts";
import { resolveEffectiveModelsCatalog } from "../../../packages/harness/src/models/catalog.ts";
import { enabledModelPool, isEnabledModel } from "../../../packages/harness/src/models/in-force.ts";
import { DEFAULT_OPENROUTER_MODEL_ID } from "../../../packages/harness/src/models/ids.ts";
import { MemoryState } from "../../../packages/harness/src/state/in-memory.ts";
import { FakeCore } from "../../../packages/harness/test/fakes/core.ts";

const SONNET = { id: "anthropic/claude-sonnet-4.5", name: "House Sonnet", note: "All-rounder." };
const CUSTOM = { id: "lab/fast-1", name: "Fast One", note: "Cheap lookups." };
const NOVA = { id: "amazon.nova-pro-v1:0", name: "Nova", note: "" };
const on = (provider: string, models: { id: string; name: string; note: string }[]) =>
  models.map((m) => ({ provider, ...m }));
const openrouter = {
  model_provider: "openrouter",
  lead_model: SONNET.id,
  specialist_model: "",
  enabled_models: on("openrouter", [SONNET, CUSTOM]),
};

beforeEach(() => {
  for (const k of ["CONCLAVE_MODEL_PROVIDER", "CONCLAVE_MODEL_ID", "CONCLAVE_SPECIALIST_MODEL_ID"])
    vi.stubEnv(k, undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("the enabled pool", () => {
  it("is exactly what the admin listed for the provider in use, in that order", () => {
    expect(enabledModelPool(openrouter)).toEqual(on("openrouter", [SONNET, CUSTOM]));
    expect(isEnabledModel(CUSTOM.id, openrouter)).toBe(true);
    expect(isEnabledModel("openai/gpt-5.4", openrouter)).toBe(false);
    expect(isEnabledModel(NOVA.id, openrouter)).toBe(false);

    const cat = resolveEffectiveModelsCatalog(openrouter);
    expect(cat).toMatchObject({
      provider: "openrouter",
      default_model: SONNET.id,
      specialist_model: SONNET.id,
    });
    expect(cat).not.toHaveProperty("allow_custom");
    expect(cat.models.map(({ id, name, note, group }) => ({ id, name, note, group }))).toEqual([
      { ...SONNET, group: "Anthropic" },
      { ...CUSTOM, group: "Lab" },
    ]);
    expect(cat.models.every((m) => m.thinking_levels.length > 0)).toBe(true);
  });

  it("is one fixed model for the scripted demo", () => {
    const pool = enabledModelPool({ model_provider: "scripted", model_pools: { openrouter: [SONNET] } });
    expect(pool.map((m) => [m.provider, m.id])).toEqual([["scripted", "planner"]]);
  });

  it("uses the environment's provider when no admin chose one, even if core took it for another", () => {
    vi.stubEnv("CONCLAVE_MODEL_PROVIDER", "openrouter");
    const cfg = {
      model_provider: "",
      lead_model: SONNET.id,
      enabled_models: on("scripted", [{ id: "planner", name: "Demo", note: "" }]),
      model_pools: { openrouter: [SONNET, CUSTOM], bedrock: [NOVA] },
    };
    expect(enabledModelPool(cfg)).toEqual(on("openrouter", [SONNET, CUSTOM]));
  });

  it("always has the default in force, so CONCLAVE_MODEL_ID works until an admin picks a lead model", () => {
    vi.stubEnv("CONCLAVE_MODEL_PROVIDER", "openrouter");
    vi.stubEnv("CONCLAVE_MODEL_ID", "openai/gpt-4o");
    const blank = {
      model_provider: "",
      lead_model: "us.anthropic.claude-sonnet-4-6",
      model_pools: { openrouter: [SONNET] },
    };
    expect(enabledModelPool(blank).map((m) => m.id)).toEqual(["openai/gpt-4o", SONNET.id]);
    expect(resolveEffectiveModelsCatalog(blank).default_model).toBe("openai/gpt-4o");
    expect(isEnabledModel("openai/gpt-4o", openrouter)).toBe(false);
  });

  it("leaves out Bedrock ids that are malformed", () => {
    const cfg = {
      model_provider: "bedrock",
      lead_model: NOVA.id,
      specialist_model: NOVA.id,
      enabled_models: on("bedrock", [NOVA, { id: "Made.Up/v1", name: "Made up", note: "" }]),
    };
    expect(enabledModelPool(cfg)).toEqual(on("bedrock", [NOVA]));
    const cat = resolveEffectiveModelsCatalog(cfg);
    expect(cat.models.map((m) => m.id)).toEqual([NOVA.id]);
    expect(cat.unavailable).toEqual(["Made.Up/v1"]);
    expect(resolveEffectiveModelsCatalog(openrouter).unavailable).toEqual([]);
  });

  it("has Bedrock ids the catalog doesn't know and ARNs, under the names an admin gave them", () => {
    const app = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6";
    const pool = [
      { id: "anthropic.claude-next-9-v1:0", name: "Next", note: "" },
      {
        id: "arn:aws:bedrock:eu-west-1::foundation-model/anthropic.claude-sonnet-4-6",
        name: "House Sonnet",
        note: "All-rounder.",
      },
      { id: app, name: "Team profile", note: "" },
      { id: `${app}x`, name: "Team Sonnet", note: "", base_model: "us.anthropic.claude-sonnet-4-6" },
    ];
    const cfg = { model_provider: "bedrock", lead_model: app, enabled_models: on("bedrock", pool) };
    const cat = resolveEffectiveModelsCatalog(cfg);
    expect(cat).toMatchObject({ default_model: app, unavailable: [] });
    expect(cat.models.map((m) => [m.name, m.group, m.reasoning])).toEqual([
      ["Next", "Anthropic", false],
      ["House Sonnet", "Anthropic", true],
      ["Team profile", "Amazon Bedrock", false],
      ["Team Sonnet", "Anthropic", true],
    ]);
    expect(isEnabledModel(app, cfg)).toBe(true);
    expect(isEnabledModel(`${app}y`, cfg)).toBe(false);
  });

  it("is never widened by the environment once an admin chose the provider", () => {
    vi.stubEnv("CONCLAVE_MODEL_PROVIDER", "bedrock");
    vi.stubEnv("CONCLAVE_MODEL_ID", "us.anthropic.claude-sonnet-4-6");
    vi.stubEnv("CONCLAVE_SPECIALIST_MODEL_ID", "us.anthropic.claude-haiku-4-5-20251001-v1:0");
    const cfg = {
      model_provider: "bedrock",
      lead_model: NOVA.id,
      specialist_model: "",
      enabled_models: on("bedrock", [NOVA]),
    };
    expect(enabledModelPool(cfg)).toEqual(on("bedrock", [NOVA]));
    expect(resolveEffectiveModelsCatalog(cfg)).toMatchObject({
      default_model: NOVA.id,
      specialist_model: NOVA.id,
    });
    for (const lead_model of ["Made.Up/v1", "us.anthropic.claude-sonnet-4-6", ""]) {
      expect(enabledModelPool({ ...cfg, lead_model })).toEqual(on("bedrock", [NOVA]));
      expect(resolveEffectiveModelsCatalog({ ...cfg, lead_model }).default_model).toBe(NOVA.id);
    }
    expect(
      enabledModelPool({ ...openrouter, lead_model: "lab/other", specialist_model: "lab/third" }),
    ).toEqual(on("openrouter", [SONNET, CUSTOM]));
  });

  it("is empty when no enabled model can be called, and never falls back to the built-in list", () => {
    const made = { id: "Made.Up/v1", name: "Made up", note: "" };
    const cfg = { model_provider: "bedrock", lead_model: made.id, enabled_models: on("bedrock", [made]) };
    expect(resolveEffectiveModelsCatalog(cfg)).toEqual({
      provider: "bedrock",
      default_model: "",
      specialist_model: "",
      models: [],
      unavailable: [made.id],
      unpriced: [],
    });
    expect(
      enabledModelPool({ model_provider: "openrouter", enabled_models: [], model_pools: { openrouter: [] } }),
    ).toEqual([]);
  });

  it("falls back to the built-in list for a core that serves no pool", () => {
    const pool = enabledModelPool({ model_provider: "openrouter" });
    expect(pool.some((m) => m.id === DEFAULT_OPENROUTER_MODEL_ID)).toBe(true);
    expect(pool.length).toBeGreaterThan(5);
  });
});

describe("the agents API", () => {
  let core: FakeCore;
  let client: CoreClient;
  let api: ReturnType<typeof createApi>;
  let base: string;
  const started: Record<string, unknown>[] = [];
  const temporal = {
    workflow: {
      start: async (_type: unknown, opts: { args: Record<string, unknown>[] }) => {
        started.push(opts.args[0]!);
        return { workflowId: "wf" };
      },
    },
  } as unknown as Client;

  beforeAll(async () => {
    core = await new FakeCore().start();
    client = new CoreClient({ sessionUrl: core.url, brokerUrl: core.url });
    api = createApi({ core: client, temporal, parks: new MemoryState(), checkCaller: async () => true });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    api.close();
    core.stop();
  });
  beforeEach(() => {
    started.length = 0;
    client.clearCache();
    core.runtimeConfigOverride = openrouter;
  });

  const run = (model_id?: string) =>
    fetch(`${base}/v1/runs`, {
      method: "POST",
      body: JSON.stringify({ space_id: "sp", requested_by: "ana", prompt: "Hi", model_id }),
    });

  it("lists only the pool", async () => {
    const cat = await (await fetch(`${base}/v1/models`)).json();
    expect(cat.models.map((m: { id: string; note: string }) => [m.id, m.note])).toEqual([
      [SONNET.id, SONNET.note],
      [CUSTOM.id, CUSTOM.note],
    ]);
  });

  it("refuses a run on a model outside the pool, before any task exists", async () => {
    const tasks = core.tasks.size;
    for (const id of ["openai/gpt-5.4", "not a model", NOVA.id]) {
      const res = await run(id);
      expect(res.status).toBe(400);
      expect((await res.json()).detail).toContain(`"${id}" isn't enabled`);
    }
    expect(core.tasks.size).toBe(tasks);
    expect(started).toEqual([]);

    expect((await run(CUSTOM.id)).status).toBe(201);
    expect((await run()).status).toBe(201);
    expect(started.map((a) => a.modelId)).toEqual([CUSTOM.id, undefined]);
  });

  it("doesn't guess when it can't read which models are enabled", async () => {
    const spy = vi.spyOn(client, "runtimeConfig").mockRejectedValue(new Error("core is away"));
    expect((await run(CUSTOM.id)).status).toBe(503);
    expect((await fetch(`${base}/v1/models`)).status).toBe(503);
    spy.mockRestore();
    expect(started).toEqual([]);
  });

  it("runs a queued workflow on the default when its model was turned off", async () => {
    const lines: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const launch = (launch_id: string, model_id: string) => ({
      launch_id,
      task_id: core.root("lead").task_id,
      prompt: "Go",
      model_id,
    });
    core.launches.push(launch("lnc_on", CUSTOM.id), launch("lnc_off", "openai/gpt-5.4"));
    expect(await launchOnce(client, temporal)).toBe(2);
    expect(started.map((a) => a.modelId)).toEqual([CUSTOM.id, undefined]);
    const events = lines
      .flatMap((l) => l.split("\n"))
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as { event?: string });
    expect(events.filter((e) => e.event === "launcher.model_fallback")).toHaveLength(1);
    stderr.mockRestore();
  });

  it("moves queued runs to the Bedrock default when an admin leaves OpenRouter, and offers only Bedrock", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const arn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6";
    core.runtimeConfigOverride = {
      model_provider: "bedrock",
      lead_model: arn,
      specialist_model: "",
      enabled_models: on("bedrock", [{ id: arn, name: "Team Sonnet", note: "" }, NOVA]),
      model_pools: {
        openrouter: [SONNET, CUSTOM],
        bedrock: [{ id: arn, name: "Team Sonnet", note: "" }, NOVA],
      },
    };
    const launch = (launch_id: string, model_id: string) => ({
      launch_id,
      task_id: core.root("lead").task_id,
      prompt: "Go",
      model_id,
    });
    core.launches.push(launch("lnc_or", SONNET.id), launch("lnc_arn", arn));
    expect(await launchOnce(client, temporal)).toBe(2);
    expect(started.map((a) => a.modelId)).toEqual([undefined, arn]);
    stderr.mockRestore();

    expect((await run(SONNET.id)).status).toBe(400);
    expect((await run(arn)).status).toBe(201);
    const cat = await (await fetch(`${base}/v1/models`)).json();
    expect([cat.provider, cat.default_model, ...cat.models.map((m: { id: string }) => m.id)]).toEqual([
      "bedrock",
      arn,
      arn,
      NOVA.id,
    ]);
  });

  it("says which enabled models have no known price, of either provider", async () => {
    const app = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/";
    const row = (id: string, base_model?: string) => ({
      id,
      name: id,
      note: "",
      ...(base_model ? { base_model } : {}),
    });
    core.runtimeConfigOverride = {
      model_provider: "openrouter",
      lead_model: SONNET.id,
      specialist_model: "",
      enabled_models: on("openrouter", [SONNET, row("newlab/thing-9"), row("newlab/thing-9:free")]),
      model_pools: {
        openrouter: [SONNET, row("newlab/thing-9"), row("newlab/thing-9:free")],
        bedrock: [
          NOVA,
          row(`${app}known`, "anthropic.claude-sonnet-4-6"),
          row(`${app}wrong`, "anthropic.claude-nonexistent-9"),
          row("us.anthropic.claude-opus-9-9-v1:0"),
        ],
      },
    };
    const cat = await (await fetch(`${base}/v1/models`)).json();
    expect(cat.unpriced).toEqual(["newlab/thing-9", `${app}wrong`, "us.anthropic.claude-opus-9-9-v1:0"]);
  });

  it("keeps a queued run's model when it can't read which are enabled", async () => {
    const spy = vi.spyOn(client, "runtimeConfig");
    for (const failure of [
      () => Promise.reject(new Error("core is away")),
      () => Promise.resolve(undefined),
    ]) {
      spy.mockImplementation(failure);
      core.launches.push({
        launch_id: "lnc",
        task_id: core.root("lead").task_id,
        prompt: "Go",
        model_id: "lab/pinned",
      } as never);
      expect(await launchOnce(client, temporal)).toBe(1);
    }
    spy.mockRestore();
    expect(started.map((a) => a.modelId)).toEqual(["lab/pinned", "lab/pinned"]);
  });
});
