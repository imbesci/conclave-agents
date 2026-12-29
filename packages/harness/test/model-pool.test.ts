/** Which model a run, its subagents and its title use, when an admin chose the provider and when nobody did. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { z } from "zod";

import {
  type ConclaveModels,
  CoreClient,
  createConclaveModels,
  McpBridge,
  MemoryState,
  resolveTitleModel,
  type RunDeps,
  runHarness,
  type RunInput,
} from "../src/index.ts";
import { FakeCore, FakeMcp } from "./fakes.ts";

const SONNET = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
const HAIKU = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const NOVA = "amazon.nova-pro-v1:0";
const UNKNOWN = "Made.Up/v9"; // saved before core checked the shape

let core: FakeCore;
let stderr: MockInstance;
let logLines: string[];
beforeAll(async () => {
  core = await new FakeCore().start();
});
afterAll(() => core.stop());
beforeEach(() => {
  vi.stubEnv("CONCLAVE_MODEL_PROVIDER", "bedrock");
  vi.stubEnv("CONCLAVE_MODEL_ID", SONNET);
  vi.stubEnv("CONCLAVE_SPECIALIST_MODEL_ID", HAIKU);
  vi.stubEnv("CONCLAVE_TITLE_MODEL_ID", undefined);
  logLines = [];
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    logLines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
});
afterEach(() => {
  vi.unstubAllEnvs();
  stderr.mockRestore();
  core.runtimeConfigOverride = {};
});

const list = (ids: string[]) => ids.map((id) => ({ id, name: id, note: "" }));
/** What core serves once an admin chose Bedrock. */
const bedrock = (pool: string[], lead_model: string, specialist_model = "") => ({
  model_provider: "bedrock",
  lead_model,
  specialist_model,
  enabled_models: list(pool).map((m) => ({ provider: "bedrock", ...m })),
  model_pools: { openrouter: [], bedrock: list(pool) },
});

type Reply = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0][number];

/** Bedrock as a live worker has it, answering from a script. `used` gets the model of every call. */
function live(replies: Reply[] = [fauxAssistantMessage([fauxText("Done.")])]) {
  const used: string[] = [];
  const faux = fauxProvider({
    provider: "amazon-bedrock",
    models: [SONNET, HAIKU, NOVA].map((id) => ({ id, contextWindow: 200_000, maxTokens: 8192 })),
  });
  faux.setResponses(replies);
  const registry = createModels();
  registry.setProvider({
    ...faux.provider,
    stream: (model, ctx, opts) => (used.push(model.id), faux.provider.stream(model, ctx, opts)),
    streamSimple: (model, ctx, opts) => (used.push(model.id), faux.provider.streamSimple(model, ctx, opts)),
  });
  const own: ConclaveModels = { ...createConclaveModels("bedrock"), models: registry };
  const models = { ...own, forActivation: () => own };
  const state = new MemoryState();
  const deps: RunDeps = {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({}),
    models,
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-pool-")),
  };
  return { deps, used };
}

async function run(role: string, over: Partial<RunInput> = {}, l = live()) {
  const task = core.root(role);
  const out = await runHarness({ rootTaskId: task.task_id, prompt: "Hi", workflowId: `wf-${task.task_id}`, ...over }, l.deps);
  return { out, used: l.used, task };
}

const title = (cfg: object, asked?: string) => resolveTitleModel(live().deps.models, "amazon-bedrock", cfg, asked)?.id;

describe("a run with a provider an admin chose", () => {
  it("uses the lead model where no specialist is set, whatever the environment names", async () => {
    core.runtimeConfigOverride = bedrock([NOVA], NOVA);
    for (const role of ["lead", "researcher"]) {
      const { out, used } = await run(role);
      expect(out.kind).toBe("done");
      expect(used).toEqual([NOVA]);
    }
    core.runtimeConfigOverride = bedrock([NOVA, SONNET], NOVA, SONNET);
    expect((await run("researcher")).used).toEqual([SONNET]);
  });

  it("uses an enabled model in place of a malformed default", async () => {
    core.runtimeConfigOverride = bedrock([UNKNOWN, NOVA], UNKNOWN);
    for (const role of ["lead", "researcher"]) expect((await run(role)).used).toEqual([NOVA]);
    const parsedLogs = logLines
      .flatMap((l) => l.split("\n"))
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as { event?: string; msg?: string });
    expect(parsedLogs.some((r) => r.event === "harness.model_fallback" && r.msg?.includes(UNKNOWN))).toBe(true);
    // A specialist that can't run gives way to the lead model.
    core.runtimeConfigOverride = bedrock([NOVA, SONNET, UNKNOWN], SONNET, UNKNOWN);
    expect((await run("researcher")).used).toEqual([SONNET]);
  });

  it("uses the default in place of a model that was turned off after the run was asked for", async () => {
    core.runtimeConfigOverride = bedrock([NOVA, SONNET], NOVA);
    expect((await run("lead", { modelId: SONNET })).used).toEqual([SONNET]);
    expect((await run("lead", { modelId: HAIKU })).used).toEqual([NOVA]);
    const parsedLogs = logLines
      .flatMap((l) => l.split("\n"))
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as { event?: string; msg?: string });
    expect(parsedLogs.some((r) => r.event === "harness.model_fallback" && r.msg?.includes(HAIKU))).toBe(true);
  });

  it("uses the Bedrock default for a run that names an OpenRouter model, for every role", async () => {
    // As when it was queued before an admin moved from OpenRouter to Bedrock. The old list is still saved.
    const cfg = bedrock([NOVA, SONNET], NOVA);
    core.runtimeConfigOverride = { ...cfg, model_pools: { ...cfg.model_pools, openrouter: list(["anthropic/claude-sonnet-4.5"]) } };
    for (const role of ["lead", "researcher"]) {
      const { out, used } = await run(role, { modelId: "anthropic/claude-sonnet-4.5", thinkingLevel: "high" });
      expect(out.kind).toBe("done");
      expect(used).toEqual([NOVA]);
    }
    expect(title(cfg, "anthropic/claude-sonnet-4.5")).toBe(NOVA);
  });

  it("fails with the reason when none of the enabled models can run", async () => {
    core.runtimeConfigOverride = bedrock([UNKNOWN], UNKNOWN);
    for (const modelId of [undefined, SONNET]) {
      const { out, used } = await run("lead", { modelId });
      expect(out).toMatchObject({ kind: "failed", reason: expect.stringContaining("None of the models enabled for Amazon Bedrock") });
      expect(used).toEqual([]);
    }
    // A file left by a try that never got to a conversation doesn't make it a run that goes on.
    const l = live();
    const task = core.root("lead");
    mkdirSync(join(l.deps.harnessDir, task.task_id));
    writeFileSync(join(l.deps.harnessDir, task.task_id, "main.jsonl"), "");
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "Hi", workflowId: "wf-again" }, l.deps);
    expect(out).toMatchObject({ kind: "failed", reason: expect.stringContaining("None of the models") });
    expect(l.used).toEqual([]);
  });

  it("shows a lead only the enabled models, and holds its subagents to them", async () => {
    core.runtimeConfigOverride = bedrock([NOVA, UNKNOWN], NOVA);
    let offered = "";
    const delegate = (more: object) => fauxToolCall("delegate", { title: "Look it up", task: "Look it up.", ...more });
    const l = live([
      (ctx) => {
        offered = JSON.stringify(ctx);
        return fauxAssistantMessage([delegate({ model: HAIKU })], { stopReason: "toolUse" });
      },
      fauxAssistantMessage([fauxText("Found.")]),
      fauxAssistantMessage([delegate({ model_tier: "fast" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Found.")]),
      fauxAssistantMessage([fauxText("Done.")]),
    ]);
    expect((await run("lead", {}, l)).out).toMatchObject({ kind: "done", text: "Done." });
    expect(l.used).toEqual([NOVA, NOVA, NOVA, NOVA, NOVA]);
    expect(offered).toContain(`- ${NOVA} (`);
    for (const id of [HAIKU, SONNET, UNKNOWN]) expect(offered).not.toContain(id);
  });
});

describe("a run that waited for an approval", () => {
  it("goes on with the model it started on, even when no enabled model can run by then", async () => {
    core.runtimeConfigOverride = bedrock([NOVA], NOVA);
    const l = live([
      fauxAssistantMessage([fauxToolCall("store1__export", { query: "Northwind" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Exported.")]),
    ]);
    const exports = await new FakeMcp("store1", { export: { schema: { query: z.string() }, impl: () => ({ text: "{}" }) } }).start();
    Object.assign(l.deps, { bridge: new McpBridge({ store1: exports.url }), toolDiscovery: "eager" });
    try {
      core.toolGates.set("store1.export", { approvalId: "apr_pool", status: "approval_required" });
      const first = await run("lead", {}, l);
      expect(first.out).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
      core.toolGates.set("store1.export", { approvalId: "apr_pool", status: "approved" });
      core.runtimeConfigOverride = bedrock([UNKNOWN], UNKNOWN);
      const park = (await l.deps.parks.lookupAll("apr_pool"))[0]!;
      const decisions = [{ approvalId: "apr_pool", piTaskId: park.piTaskId, status: "approved" }];
      const id = first.task.task_id;
      const out = await runHarness({ rootTaskId: id, prompt: "Hi", workflowId: `wf-${id}`, decisions }, l.deps);
      expect(out).toMatchObject({ kind: "done", text: "Exported." });
      expect(l.used).toEqual([NOVA, NOVA]);
    } finally {
      core.toolGates.delete("store1.export");
      exports.stop();
    }
  });
});

describe("a run where no admin chose the provider", () => {
  it("keeps the environment's lead and specialist models", async () => {
    core.runtimeConfigOverride = { ...bedrock([NOVA], ""), model_provider: "" };
    expect((await run("lead")).used).toEqual([SONNET]);
    expect((await run("researcher")).used).toEqual([HAIKU]);
    // Core is seeded with a lead model. It doesn't stand in for the specialist here.
    core.runtimeConfigOverride = { ...bedrock([NOVA], NOVA), model_provider: "" };
    expect((await run("lead")).used).toEqual([NOVA]);
    expect((await run("researcher")).used).toEqual([HAIKU]);
  });
});

describe("the title of a session", () => {
  it("is written by an enabled model once an admin chose the provider", () => {
    vi.stubEnv("CONCLAVE_TITLE_MODEL_ID", HAIKU);
    expect(title(bedrock([SONNET, NOVA], NOVA))).toBe(NOVA);
    expect(title(bedrock([SONNET, NOVA], NOVA), SONNET)).toBe(SONNET);
    expect(title(bedrock([SONNET, NOVA], NOVA), HAIKU)).toBe(NOVA);
    expect(title(bedrock([SONNET, NOVA], NOVA, SONNET))).toBe(SONNET);
    expect(title(bedrock([SONNET, NOVA, HAIKU], NOVA, SONNET))).toBe(HAIKU);
    expect(title(bedrock([UNKNOWN], UNKNOWN))).toBeUndefined();
  });

  it("is written by the environment's models otherwise", () => {
    const blank = { ...bedrock([NOVA], NOVA), model_provider: "" };
    expect(title(blank)).toBe(HAIKU);
    vi.stubEnv("CONCLAVE_TITLE_MODEL_ID", SONNET);
    expect(title(blank)).toBe(SONNET);
  });
});
