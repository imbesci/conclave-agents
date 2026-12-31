import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createModels, type Message as ModelMessage } from "@earendil-works/pi-ai";
import { stream as bedrockStream } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AGENTS, serversOf, toolMatches } from "@conclave/agent-defs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  conclaveExtension,
  type ConclaveModels,
  CoreClient,
  createConclaveModels,
  McpBridge,
  MemoryState,
  runHarness,
  RunInterrupted,
  type RunDeps,
} from "../../src/index.ts";
import { withNotice } from "../../src/extension/prompt/notices.ts";
import { FakeCore } from "../fakes/core.ts";
import { FakeMcp } from "../fakes/mcp.ts";

let core: FakeCore;
let store1: FakeMcp;
let sandbox: FakeMcp;

beforeAll(async () => {
  core = await new FakeCore().start();
  store1 = await new FakeMcp("store1", {
    search: {
      schema: { query: z.string() },
      impl: ({ query }) => ({ text: JSON.stringify({ items: [{ id: query }] }) }),
    },
    get: { schema: { record_id: z.string() }, impl: () => ({ text: "{}" }) },
  }).start();
  const ok = { schema: {}, impl: () => ({ text: "{}" }) };
  sandbox = await new FakeMcp("sandbox", {
    python: {
      schema: { code: z.string() },
      impl: () => ({ text: JSON.stringify({ items: [{ stdout: "42" }] }) }),
    },
    seed_from_parent: {
      schema: { paths: z.array(z.string()) },
      impl: ({ paths }) => ({ text: JSON.stringify({ paths }) }),
    },
    export: ok,
    reset: ok,
    release: ok,
  }).start();
});

afterAll(() => {
  for (const s of [core, store1, sandbox]) s?.stop();
});

beforeEach(() => {
  core.tasks.clear();
  core.toolGates.clear();
  core.streamEvents = [];
  core.statuses = [];
  core.memories = [];
  sandbox.calls = [];
});

function deps(over: Partial<RunDeps> = {}): RunDeps & { state: MemoryState } {
  const state = new MemoryState();
  return {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({ store1: store1.url, sandbox: sandbox.url }),
    models: createConclaveModels("faux"),
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    state,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-generic-subagent-")),
    ...over,
  };
}

type Message = { role: string; content?: unknown; toolsAdded?: { name: string }[]; toolsRemoved?: string[] };
type Turn = {
  offered: string[];
  asked: string;
  last: string;
  system: string;
  model: string;
  answers: number;
  messages: ModelMessage[];
};
type Reply = ReturnType<typeof fauxAssistantMessage>;

const textOf = (m: Message | undefined) =>
  typeof m?.content === "string"
    ? m.content
    : ((m?.content ?? []) as { text?: string }[]).map((c) => c.text ?? "").join("");
const say = (words: string) => fauxAssistantMessage([fauxText(words)]);
const use = (name: string, args: Record<string, unknown>) =>
  fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });

const filesOf = (d: RunDeps) =>
  readdirSync(d.harnessDir, { recursive: true, encoding: "utf8" })
    .map((f) => join(d.harnessDir, f))
    .filter((f) => statSync(f).isFile());

function play(d: RunDeps, args: Record<string, unknown>, child: (turn: Turn) => Reply = () => say("Done.")) {
  const turns: { lead: Turn[]; child: Turn[] } = { lead: [], child: [] };
  const respond = (
    ctx: { messages: readonly unknown[] },
    _options: unknown,
    _state: unknown,
    model: { id: string },
  ) => {
    const messages = ctx.messages as Message[];
    const offered = new Set<string>();
    for (const m of messages.filter((m) => m.role === "system")) {
      for (const t of m.toolsAdded ?? []) offered.add(t.name);
      for (const name of m.toolsRemoved ?? []) offered.delete(name);
    }
    const turn: Turn = {
      offered: [...offered].sort(),
      asked: textOf(messages.find((m) => m.role === "user")),
      last: textOf(messages.at(-1)),
      system: JSON.stringify(messages.filter((m) => m.role === "system")),
      model: model.id,
      answers: messages.filter((m) => m.role === "toolResult").length,
      messages: [...messages] as ModelMessage[],
    };
    if (turn.asked.includes("Do the piece")) {
      turns.child.push(turn);
      return child(turn);
    }
    turns.lead.push(turn);
    return turn.answers ? say("All in.") : use("delegate", { task: "Do the piece", ...args });
  };
  d.models.faux!.setResponses(Array.from({ length: 40 }, () => respond as never));
  return turns;
}

async function delegate(
  args: Record<string, unknown>,
  child?: (turn: Turn) => Reply,
  d = deps(),
  scope?: string[],
) {
  const turns = play(d, args, child);
  const task = core.root("lead");
  if (scope) task.scope = scope;
  const out = await runHarness(
    { rootTaskId: task.task_id, prompt: "Build it all", workflowId: `wf-${task.task_id}` },
    d,
  );
  const childTask = [...core.tasks.values()].find((t) => t.parent_task_id === task.task_id);
  return { out, turns, task, childTask, d, steps: await d.state.listSteps(task.task_id) };
}

async function toBedrock(messages: ModelMessage[]) {
  const model = {
    id: "anthropic.claude-sonnet-5-5-v1:0",
    name: "Claude",
    api: "bedrock-converse-stream",
    provider: "amazon-bedrock",
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
    reasoning: true,
    input: ["text"],
    contextWindow: 200_000,
    maxTokens: 8_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as const;
  let sent: { role: string; content: Record<string, unknown>[] }[] | undefined;
  const onPayload = (payload: unknown) => {
    sent = (payload as { messages: typeof sent }).messages;
    throw new Error("far enough");
  };
  for await (const _ of bedrockStream(
    model as never,
    { messages } as never,
    { region: "us-east-1", onPayload } as never,
  ));
  if (!sent) throw new Error("nothing was built");
  return sent;
}
const alternates = (sent: { role: string }[]) =>
  sent.every((m, i) => m.role === (i % 2 ? "assistant" : "user"));

describe("the generic subagent", () => {
  it("is the one role a lead delegates to, and matches any tool", () => {
    expect(AGENTS.lead.delegates).toEqual(["subagent"]);
    expect(AGENTS.subagent).toMatchObject({ tools: ["*"], delegates: [], modelTier: "lead" });
    expect(toolMatches("*", "sandbox.python")).toBe(true);
    expect(serversOf(AGENTS.subagent)).toEqual([]);
    expect(Object.keys(AGENTS)).toEqual(expect.arrayContaining(["researcher", "reviewer", "analyst"]));
  });

  it("gets every tool of the lead's scope, a dynamic connector's too, and none that is switched off", () => {
    const d = deps();
    const tools = ["store1.search", "sandbox.python", "netsuite.list_invoices", "actions.email_send"].map(
      (full) => {
        const [server, name] = full.split(".") as [string, string];
        return { server, name, description: full, inputSchema: { type: "object" as const, properties: {} } };
      },
    );
    const { toolsFor, extension } = conclaveExtension(tools as never, {
      core: d.core,
      bridge: d.bridge,
      parks: d.parks,
      workflowId: "wf",
      dynamicServers: new Map([["netsuite", {}]]) as never,
      disabledToolPatterns: ["actions.*"],
    });
    const names = (scope?: string[]) => toolsFor("subagent", scope).map((t) => t.name);
    const every = ["store1__search", "sandbox__python", "netsuite__list_invoices", "artifacts__create"];
    const all = ["store1.*", "sandbox.*", "netsuite.*", "artifacts.*", "actions.*"];
    expect(names(all)).toEqual(expect.arrayContaining(every));
    expect(names(all)).not.toContain("actions__email_send");
    expect(names(all), "a subagent has none of its own").not.toContain("delegate");
    expect(names(undefined), "without core's word for what the lead has").toEqual([]);
    expect(names([])).toEqual([]);
    expect(extension.tools!.map((t) => t.name)).toEqual(
      expect.arrayContaining([...every, "actions__email_send", "memory__read"]),
    );
    expect(names(["netsuite.*", "sandbox.*"])).toEqual(["sandbox__python", "netsuite__list_invoices"]);
    expect(toolsFor("lead", ["store1.*"]).map((t) => t.name)).toContain("delegate");
    expect(toolsFor("lead", []).map((t) => t.name)).not.toContain("delegate");

    const disabledDelegate = conclaveExtension(tools as never, {
      core: d.core,
      bridge: d.bridge,
      parks: d.parks,
      workflowId: "wf",
      disabledToolPatterns: ["delegate"],
    });
    expect(disabledDelegate.toolsFor("lead", ["store1.*"]).map((t) => t.name)).not.toContain("delegate");
  });

  it("starts with the lead's scope and tools, the sandbox included", async () => {
    const { out, turns, task, childTask, steps } = await delegate({ title: "Build Q4 Credit Deck" }, (t) =>
      t.answers ? say("Built.") : use("sandbox__python", { code: "6*7" }),
    );
    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(childTask).toMatchObject({
      agent_role: "subagent",
      title: "Build Q4 Credit Deck",
      scope: [...task.scope].sort(),
    });
    expect(turns.child[0]!.offered).toEqual(
      expect.arrayContaining(["store1__search", "sandbox__python", "sandbox__seed_from_parent"]),
    );
    for (const name of ["delegate", "sandbox__reset", "sandbox__release"])
      expect(turns.child[0]!.offered).not.toContain(name);
    expect(turns.child[0]!.asked).toBe("Do the piece");
    expect(sandbox.calls).toContainEqual({ tool: "python", task: childTask!.task_id, args: { code: "6*7" } });
    expect(turns.lead[1]!.last).toContain("Built.");
    expect(steps.map((s) => s.tool).sort()).toEqual(["delegate.subagent", "sandbox.python"]);
  });

  it("has the usual tools at once and searches for the rest when there are many", async () => {
    const { out, turns } = await delegate(
      { title: "Look wide" },
      (t) =>
        t.answers === 0
          ? use("tool_search", { query: "warehouse record by id" })
          : t.answers === 1
            ? use("store1__get", { record_id: "Northwind" })
            : say("Found."),
      deps({ toolDiscovery: "deferred" }),
    );
    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(turns.lead[0]!.offered, "a lead needn't search for it").toContain("delegate");
    expect(turns.lead[0]!.offered).not.toContain("sandbox__seed_from_parent");
    const [first, second, third] = turns.child;
    expect(first!.offered).toEqual(
      expect.arrayContaining(["tool_search", "sandbox__python", "sandbox__seed_from_parent"]),
    );
    expect(first!.offered).toContain("store1__search");
    expect(first!.offered).not.toContain("store1__get");
    expect(first!.system).toContain("<available_tools>");
    expect(first!.system).toContain("<finding_tools>");
    expect(second!.offered).toContain("store1__get");
    expect(third!.last).toBe("{}");
  });

  it("is limited to allowed_tools, however the lead writes them, and then has them all at once", async () => {
    const { turns, childTask } = await delegate(
      { title: "Narrow", allowed_tools: ["store1__search", "sandbox.python"], seed_paths: ["/work/a.csv"] },
      undefined,
      deps({ toolDiscovery: "deferred" }),
    );
    expect(childTask!.scope).toEqual(["sandbox.python", "sandbox.seed_from_parent", "store1.search"]);
    expect(turns.child[0]!.offered).toEqual([
      "sandbox__python",
      "sandbox__seed_from_parent",
      "store1__search",
    ]);

    const whole = await delegate({ title: "One server", allowed_tools: ["store1"] });
    expect(whole.turns.child[0]!.offered).toEqual(["store1__get", "store1__search"]);
    const none = await delegate({ title: "Left empty", allowed_tools: [] });
    expect(none.childTask!.scope).toEqual([...none.task.scope].sort());
  });

  it.each([
    ["a misspelled one", ["store1.search", "stroe1__get", "sandbox"], undefined, "stroe1__get"],
    [
      "several, and one that is only a server",
      ["erp", "store1.get", " store1.find "],
      undefined,
      "erp, store1.find",
    ],
    [
      "one the lead doesn't have",
      ["store1.search", "artifacts.create"],
      ["store1.*", "artifacts.read"],
      "artifacts.create",
    ],
    [
      "one of a sandbox the lead doesn't have",
      ["store1.search", "sandbox.seed_from_parent"],
      ["store1.*"],
      "sandbox.seed_from_parent",
    ],
  ])(
    "isn't started when allowed_tools names %s, and the lead learns which",
    async (_, allowed_tools, scope, wrong) => {
      const { out, turns, childTask, steps, d, task } = await delegate(
        { title: "Typo", allowed_tools },
        undefined,
        deps(),
        scope,
      );
      expect(out).toMatchObject({ kind: "done", text: "All in." });
      expect(childTask).toBeUndefined();
      expect(turns.child).toEqual([]);
      expect(turns.lead[1]!.last).toContain(
        `allowed_tools names tools you don't have: ${wrong}. No subagent was started.`,
      );
      expect(steps).toMatchObject([
        {
          tool: "delegate.subagent",
          title: "Typo",
          status: "failed",
          error: `allowed_tools names tools you don't have: ${wrong}.`,
        },
      ]);
      expect(steps[0]!.childTaskId).toBeUndefined();
      expect(await d.state.listSteps(task.task_id)).toHaveLength(1);
    },
  );

  it("may be limited to any tool the lead has, also the one that copies the lead's files", async () => {
    const { childTask } = await delegate({
      title: "Copy",
      allowed_tools: ["sandbox__seed_from_parent", "store1"],
    });
    expect(childTask!.scope).toEqual(
      ["sandbox.seed_from_parent", ...core.root("lead").scope.filter((t) => t.startsWith("store1."))].sort(),
    );
  });

  it("doesn't run when core leaves it no tool at all, and the lead learns why", async () => {
    const d = deps();
    const create = d.core.createChildTask.bind(d.core);
    d.core.createChildTask = async (...args) => {
      const child = await create(...args);
      core.tasks.get(child.task_id)!.scope = [];
      return { ...child, scope: [] };
    };
    const { out, turns, childTask, steps } = await delegate(
      { title: "Nothing left", allowed_tools: ["store1.search"] },
      undefined,
      d,
    );
    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(turns.child).toEqual([]);
    expect(turns.lead[1]!.last).toContain(
      "allowed_tools left the subagent no permitted tools: store1.search.",
    );
    expect(core.statuses).toContainEqual({ task: childTask!.task_id, status: "failed" });
    expect(steps).toMatchObject([
      {
        status: "failed",
        childTaskId: childTask!.task_id,
        error: expect.stringContaining("no permitted tools"),
      },
    ]);
  });

  it("reads pinned notes unless it is limited to tools that leave them out", async () => {
    core.memories = [{ memory_id: "mem_1", title: "House view", body: "x".repeat(4000), created_by: "ana" }];
    const offered = async (allowed_tools?: string[]) => {
      const { turns, childTask } = await delegate({
        title: "Notes",
        ...(allowed_tools ? { allowed_tools } : {}),
      });
      expect(turns.lead[0]!.offered).toContain("memory__read");
      return { tools: turns.child[0]!.offered, scope: childTask!.scope };
    };
    expect((await offered()).tools).toContain("memory__read");
    expect(await offered(["store1.search"])).toEqual({ tools: ["store1__search"], scope: ["store1.search"] });
    for (const name of ["memory.read", "memory__read"]) {
      expect((await offered(["store1.search", name])).tools, name).toEqual([
        "memory__read",
        "store1__search",
      ]);
    }
    for (const name of ["memory.*", "memory"]) {
      expect((await offered(["store1.search", name])).tools, name).toEqual([
        "memory__list",
        "memory__read",
        "store1__search",
      ]);
    }
  });

  it.each(["now", "before its scope was kept with it"])(
    "goes on with the same task and tools after a crash, as kept %s",
    async (when) => {
      const d1 = deps();
      const args = { title: "Narrow", allowed_tools: ["store1.search"] };
      const stop = new AbortController();
      const save = d1.state.upsertStep.bind(d1.state);
      d1.state.upsertStep = async (step) => {
        await save(step);
        if (!step.childTaskId) return;
        stop.abort();
        await new Promise((r) => setTimeout(r, 300));
      };
      play(d1, args);
      const task = core.root("lead");
      const input = { rootTaskId: task.task_id, prompt: "Build it all", workflowId: "wf-memo" };
      await expect(runHarness(input, { ...d1, interrupted: stop.signal })).rejects.toBeInstanceOf(
        RunInterrupted,
      );
      d1.state.upsertStep = save;
      const childId = [...core.tasks.values()].find((t) => t.parent_task_id === task.task_id)!.task_id;

      const kept = `"conclave.delegate.child":{"taskId":"${childId}","scope":["store1.search"]}`;
      const holding = filesOf(d1).filter((f) => readFileSync(f, "utf8").includes(kept));
      expect(holding, "both in one memo").toHaveLength(1);
      if (when !== "now") {
        const older = readFileSync(holding[0]!, "utf8").replaceAll(
          kept,
          `"conclave.delegate.task":"${childId}"`,
        );
        writeFileSync(holding[0]!, older);
      }

      const { leases, parks, steps, steers, harnessDir } = d1;
      const d2 = deps({ leases, parks, steps, steers, harnessDir });
      const turns = play(d2, args);
      expect(await runHarness(input, d2)).toMatchObject({ kind: "done", text: "All in." });
      expect(turns.child.map((t) => t.offered)).toEqual([["store1__search"]]);
      expect(
        [...core.tasks.values()].filter((t) => t.parent_task_id === task.task_id).map((t) => t.task_id),
      ).toEqual([childId]);
    },
  );

  it("is told which of the lead's files to copy first, each once", async () => {
    const seed_paths = [" /work/q4.csv ", "/work/q4.csv", "", "/work/rates.parquet"];
    const { turns, childTask, steps } = await delegate({ title: "Use the data", seed_paths }, (t) =>
      t.answers
        ? say("Ok.")
        : use("sandbox__seed_from_parent", { paths: ["/work/q4.csv", "/work/rates.parquet"] }),
    );
    const { asked } = turns.child[0]!;
    expect(asked).toMatch(
      /^<lead_workspace_files>\n[^]*`sandbox__seed_from_parent`[^]*<\/lead_workspace_files>\n\nDo the piece$/,
    );
    expect(asked).toContain('["/work/q4.csv","/work/rates.parquet"]');
    expect(sandbox.calls).toMatchObject([{ tool: "seed_from_parent", task: childTask!.task_id }]);
    expect(steps.find((s) => s.tool === "delegate.subagent")!.argsPreview).toBe("Do the piece");

    const without = await delegate({ title: "No sandbox", seed_paths, allowed_tools: ["store1.*"] });
    expect(without.turns.child[0]!.asked).toContain("you have no tool to open them");
    expect((await delegate({ title: "Blank", seed_paths: [" "] })).turns.child[0]!.asked).toBe(
      "Do the piece",
    );
  });

  it("runs on the lead's model unless the lead asks for the fast one", async () => {
    const tiers = () => {
      const faux = fauxProvider({ provider: "two-tiers", models: [{ id: "big" }, { id: "small" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const model = { provider: "two-tiers", modelId: "big" };
      return {
        models,
        model,
        specialistModel: { ...model, modelId: "small" },
        faux,
        liveSwitchable: false,
      } as ConclaveModels;
    };
    const used = async (model_tier?: string) => {
      const args = { title: "Tier", ...(model_tier ? { model_tier } : {}) };
      const { turns } = await delegate(args, undefined, deps({ models: tiers() }));
      return [turns.lead[0]!.model, turns.child[0]!.model];
    };
    expect(await used()).toEqual(["big", "big"]);
    expect(await used("lead")).toEqual(["big", "big"]);
    expect(await used("fast")).toEqual(["big", "small"]);
  });

  it("puts its title and times on the lead's step, live and saved, and times on every other step", async () => {
    const before = new Date().toISOString();
    const { steps, childTask } = await delegate({ title: "  Build Q4\n Credit Deck " }, (t) =>
      t.answers ? say("Built.") : use("sandbox__python", { code: "1" }),
    );
    const after = new Date().toISOString();
    for (const tool of ["delegate.subagent", "sandbox.python"]) {
      const step = steps.find((s) => s.tool === tool)!;
      const [running, done] = core.streamEvents.filter((e) => e.tool === tool);
      expect(running).toMatchObject({ status: "running", started_at: step.startedAt });
      expect(running).not.toHaveProperty("ended_at");
      expect(done).toMatchObject({ status: "done", started_at: step.startedAt, ended_at: step.endedAt });
      const times = [before, step.startedAt!, step.endedAt!, after];
      expect([...times].sort()).toEqual(times);
    }
    const lead = steps.find((s) => s.tool === "delegate.subagent")!;
    expect(lead).toMatchObject({
      title: "Build Q4 Credit Deck",
      label: "Build Q4 Credit Deck",
      childTaskId: childTask!.task_id,
    });
    const frames = core.streamEvents.filter((e) => e.tool === "delegate.subagent");
    expect(frames.every((e) => e.title === "Build Q4 Credit Deck" && e.label === e.title)).toBe(true);
    expect(core.streamEvents.find((e) => e.tool === "sandbox.python")).not.toHaveProperty("title");
  });

  it("cuts a long title, and makes one up when there is none", async () => {
    const long = await delegate({ title: "🙂".repeat(100) });
    expect([...long.childTask!.title!]).toHaveLength(80);
    expect((await delegate({ title: " \u0000 " })).childTask!.title).toBe("Subtask");
  });

  it("keeps when a step began while it waits for an approval", async () => {
    const d = deps();
    core.toolGates.set("sandbox.python", { approvalId: "apr_t", status: "approval_required" });
    const child = (t: Turn) => (t.answers ? say("Built.") : use("sandbox__python", { code: "1" }));
    const { out, task, steps } = await delegate({ title: "Needs a yes" }, child, d);
    expect(out).toMatchObject({ kind: "asleep" });
    const began = Object.fromEntries(steps.map((s) => [s.tool, s.startedAt]));
    expect(steps.map((s) => [s.status, s.endedAt])).toEqual([
      ["waiting", undefined],
      ["waiting", undefined],
    ]);

    core.toolGates.set("sandbox.python", { approvalId: "apr_t", status: "approved" });
    core.streamEvents = [];
    const { piTaskId } = (await d.state.lookup("apr_t"))!;
    const decisions = [{ approvalId: "apr_t", piTaskId, status: "approved" as const }];
    const input = {
      rootTaskId: task.task_id,
      prompt: "Build it all",
      workflowId: `wf-${task.task_id}`,
      decisions,
    };
    expect(await runHarness(input, d)).toMatchObject({ kind: "done", text: "All in." });
    for (const s of await d.state.listSteps(task.task_id)) {
      expect(s).toMatchObject({ status: "done", startedAt: began[s.tool], endedAt: expect.any(String) });
      const frames = core.streamEvents.filter((e) => e.tool === s.tool);
      expect(new Set(frames.map((e) => e.started_at))).toEqual(new Set([began[s.tool]]));
      if (s.tool === "delegate.subagent") expect(frames.every((e) => e.title === "Needs a yes")).toBe(true);
    }
  });

  it("is told before its last turns run out, so it answers in time, and none of that is kept", async () => {
    const def = AGENTS.subagent as { maxTurns: number };
    const { maxTurns } = def;
    def.maxTurns = 4;
    try {
      const { out, turns, d } = await delegate({ title: "Long one" }, (t) =>
        t.last.includes("Do NOT call any tool")
          ? say("Here is what I have.")
          : use("store1__search", { query: "more" }),
      );
      expect(out).toMatchObject({ kind: "done", text: "All in." });
      expect(
        turns.child.map(
          (t) => /\[Turn limit\] (You have one round|This is your last turn)/.exec(t.last)?.[1],
        ),
      ).toEqual([undefined, undefined, "You have one round", "This is your last turn"]);
      expect(turns.lead[1]!.last).toContain("Here is what I have.");
      expect(turns.lead.some((t) => t.last.includes("[Turn limit]"))).toBe(false);
      const stored = filesOf(d)
        .map((f) => readFileSync(f, "utf8"))
        .join("\n");
      expect(stored).toContain("Here is what I have.");
      expect(stored).not.toContain("[Turn limit]");

      for (const { messages } of turns.child.slice(2)) {
        const last = messages.at(-1)!;
        expect(last.role).toBe("toolResult");
        expect((last.content as { text: string }[]).map((c) => c.text)).toEqual([
          expect.stringContaining('"more"'),
          expect.stringMatching(/^\n\n\[Turn limit\]/),
        ]);
        expect(messages.filter((m) => m.role === "user")).toHaveLength(1);
        const sent = await toBedrock(messages);
        expect(alternates(sent)).toBe(true);
        expect(JSON.stringify(sent.at(-1)!.content)).toContain("[Turn limit]");
        const apart = await toBedrock([...messages, { role: "user", content: "[Turn limit]", timestamp: 0 }]);
        expect(alternates(apart), "a message of its own wouldn't do").toBe(false);
      }
    } finally {
      def.maxTurns = maxTurns;
    }
  });

  it("is told so in the tool result too when the tools it just found come after it", async () => {
    const def = AGENTS.subagent as { maxTurns: number };
    const { maxTurns } = def;
    def.maxTurns = 3;
    try {
      const { turns } = await delegate(
        { title: "Look wide" },
        (t) => (t.answers ? say("Found.") : use("tool_search", { query: "store1__get" })),
        deps({ toolDiscovery: "deferred" }),
      );
      const { messages } = turns.child[1]!;
      expect(messages.slice(-2).map((m) => m.role)).toEqual(["toolResult", "system"]);
      expect(textOf(messages.at(-2) as Message)).toContain("[Turn limit] You have one round");
      expect(alternates(await toBedrock(messages))).toBe(true);
    } finally {
      def.maxTurns = maxTurns;
    }
  });

  it("adds a notice to whatever was said last, and leaves the messages it was given alone", () => {
    const user = (content: unknown) => ({ role: "user", content, timestamp: 1 }) as ModelMessage;
    const words = (t: string) => ({ type: "text", text: t });
    const image = { type: "image", data: "aGk=", mimeType: "image/png" };
    const answer = { ...say("Hi"), timestamp: 2 } as ModelMessage;
    const cases: [ModelMessage[], ModelMessage[]][] = [
      [[user("Go")], [user("Go\n\nStop")]],
      [[user([words("Go"), image])], [user([words("Go"), image, words("\n\nStop")])]],
      [
        [user("Go"), answer],
        [user("Go"), answer, { role: "user", content: [words("Stop")], timestamp: 9 } as ModelMessage],
      ],
      [[], [{ role: "user", content: [words("Stop")], timestamp: 9 } as ModelMessage]],
    ];
    for (const [given, wanted] of cases) {
      const before = structuredClone(given);
      expect(withNotice(given, "Stop", 9)).toEqual(wanted);
      expect(given).toEqual(before);
    }
  });

  it("is explained to a lead that has it", async () => {
    const { turns } = await delegate({ title: "Any" });
    expect(turns.lead[0]!.system).toContain("Use `delegate` when a request has several deliverables");
    expect(turns.child[0]!.system).not.toContain("Use `delegate`");
  });
});
