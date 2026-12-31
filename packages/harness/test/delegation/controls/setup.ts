import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { z } from "zod";
import {
  type ConclaveModels,
  CoreClient,
  McpBridge,
  MemoryState,
  runHarness,
  type RunDeps,
  type RunInput,
} from "../../../src/index.ts";
import { FakeCore } from "../../fakes/core.ts";
import { FakeMcp } from "../../fakes/mcp.ts";

export let core: FakeCore;

export let store1: FakeMcp;

export let sandbox: FakeMcp;

export let files: string[] = [];

export let exportReply: { text: string; isError?: boolean; meta?: Record<string, unknown> } | undefined;

export let made = 0;

beforeAll(async () => {
  core = await new FakeCore().start();
  const ok = { schema: {}, impl: () => ({ text: "{}" }) };
  store1 = await new FakeMcp("store1", {
    search: {
      schema: { query: z.string() },
      impl: ({ query }) => ({ text: JSON.stringify({ items: [{ id: query }] }) }),
    },
    get: ok,
  }).start();
  sandbox = await new FakeMcp("sandbox", {
    python: { schema: { code: z.string() }, impl: () => ({ text: "{}", meta: { label_ids: [7] } }) },
    list_files: {
      schema: {},
      impl: () => ({
        text: JSON.stringify({ items: [{ files: files.map((path) => ({ path, type: "file", bytes: 1 })) }] }),
      }),
    },
    export: {
      schema: { path: z.string(), name: z.string().optional() },
      impl: ({ path, name }) => {
        if (exportReply) return exportReply;
        const id = `art_${++made}`;
        return {
          text: JSON.stringify({ items: [{ artifact_id: id, name: name ?? path.split("/").at(-1) }] }),
          meta: { artifact_ids: [id], label_ids: [9] },
        };
      },
    },
    copy_from_subagent: {
      schema: { subagent: z.string(), paths: z.array(z.string()), into: z.string().optional() },
      impl: ({ paths }) => ({
        text: JSON.stringify({ items: [{ files: paths.map((path: string) => ({ path })) }] }),
        meta: { label_ids: [11] },
      }),
    },
    seed_from_parent: { schema: { paths: z.array(z.string()) }, impl: () => ({ text: "{}" }) },
    ...Object.fromEntries(
      [
        "load_data",
        "office_create",
        "office_inspect",
        "office_mutate",
        "render_deliverable",
        "exec",
        "reset",
        "release",
      ].map((n) => [n, ok]),
    ),
  }).start();
});

afterAll(() => {
  for (const s of [core, store1, sandbox]) s?.stop();
});

beforeEach(() => {
  core.tasks.clear();
  core.streamEvents = [];
  core.statuses = [];
  core.reopened = [];
  core.runtimeConfigOverride = {};
  sandbox.calls = [];
  files = [];
  exportReply = undefined;
  made = 0;
});

export function threeModels(): ConclaveModels {
  const faux = fauxProvider({
    provider: "three",
    models: [{ id: "big", reasoning: true }, { id: "small", reasoning: true }, { id: "plain" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  Object.assign(models.getModel("three", "big")!, { thinkingLevelMap: { xhigh: "xhigh", max: "max" } });
  const model = { provider: "three", modelId: "big" };
  return {
    models,
    model,
    specialistModel: { ...model, modelId: "small" },
    faux,
    liveSwitchable: false,
  } as ConclaveModels;
}

export function deps(over: Partial<RunDeps> = {}): RunDeps & { state: MemoryState } {
  const state = new MemoryState();
  return {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({ store1: store1.url, sandbox: sandbox.url }),
    models: threeModels(),
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    state,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-controls-")),
    ...over,
  };
}

export type Message = {
  role: string;
  content?: unknown;
  toolsAdded?: { name: string; description: string; parameters?: unknown }[];
  toolsRemoved?: string[];
};

export type Turn = {
  offered: string[];
  tools: { name: string; description: string; parameters?: unknown }[];
  asked: string;
  last: string;
  results: string[];
  system: string;
  model: string;
  reasoning?: string;
  n: number;
};

export type Reply = ReturnType<typeof fauxAssistantMessage>;

export const textOf = (m: Message | undefined) =>
  typeof m?.content === "string"
    ? m.content
    : ((m?.content ?? []) as { text?: string }[]).map((c) => c.text ?? "").join("");

export const wordsOf = ({ toolsAdded: _, ...m }: Message): string => {
  const words: string[] = [];
  JSON.stringify(m, (_key, value) => (typeof value === "string" ? (words.push(value), value) : value));
  return words.join("\n");
};

export const say = (words: string) => fauxAssistantMessage([fauxText(words)]);

export const use = (...calls: [string, Record<string, unknown>][]) =>
  fauxAssistantMessage(
    calls.map(([name, args]) => fauxToolCall(name, args as never)),
    { stopReason: "toolUse" },
  );

export const search = () => use(["store1__search", { query: "more" }]);

export const piece = (args: Record<string, unknown> = {}): [string, Record<string, unknown>] => [
  "delegate",
  { title: "Piece", task: "PIECE one", ...args },
];

export type Status = Record<string, unknown> & {
  subagent: string;
  notes?: string[];
  exported: { artifact_id: string; name?: string }[];
};

export const statusOf = (result: string) =>
  JSON.parse(
    /<subagent_status>(.*)<\/subagent_status>$/s.exec(result.replace(/\n\n\[Turn limit\][^]*$/, ""))![1]!,
  ) as Status;

export function play(d: RunDeps, lead: (turn: Turn) => Reply, child: (turn: Turn) => Reply) {
  const turns: { lead: Turn[]; child: Turn[] } = { lead: [], child: [] };
  const respond = (
    ctx: { messages: readonly unknown[] },
    options: { reasoning?: string } | undefined,
    _s: unknown,
    model: { id: string },
  ) => {
    const messages = ctx.messages as Message[];
    const offered = new Map<string, Turn["tools"][number]>();
    for (const m of messages.filter((m) => m.role === "system")) {
      for (const t of m.toolsAdded ?? []) offered.set(t.name, t);
      for (const name of m.toolsRemoved ?? []) offered.delete(name);
    }
    const users = messages.filter((m) => m.role === "user").map(textOf);
    const isChild = users[0]!.includes("PIECE");
    const turn: Turn = {
      offered: [...offered.keys()].sort(),
      tools: [...offered.values()],
      asked: users.at(-1)!,
      last: textOf(messages.findLast((m) => m.role !== "system")),
      results: messages.filter((m) => m.role === "toolResult").map(textOf),
      system: messages
        .filter((m) => m.role === "system")
        .map(wordsOf)
        .join("\n"),
      model: model.id,
      reasoning: options?.reasoning,
      n: messages.filter((m) => m.role === "assistant").length,
    };
    turns[isChild ? "child" : "lead"].push(turn);
    return (isChild ? child : lead)(turn);
  };
  d.models.faux!.setResponses(Array.from({ length: 200 }, () => respond as never));
  return turns;
}

export async function run(
  lead: (turn: Turn) => Reply,
  child: (turn: Turn) => Reply = () => say("Done."),
  d = deps(),
  input: Partial<RunInput> = {},
) {
  const turns = play(d, lead, child);
  const task = core.root("lead");
  const out = await runHarness(
    { rootTaskId: task.task_id, prompt: "Build it all", workflowId: `wf-${task.task_id}`, ...input },
    d,
  );
  const childTasks = [...core.tasks.values()].filter((t) => t.parent_task_id === task.task_id);
  return { out, turns, task, childTasks, d };
}

export async function one(
  args: Record<string, unknown>,
  child?: (turn: Turn) => Reply,
  d?: ReturnType<typeof deps>,
  input?: Partial<RunInput>,
) {
  const r = await run((t) => (t.n ? say("All in.") : use(piece(args))), child, d, input);
  return { ...r, result: r.turns.lead[1]!.last, status: statusOf(r.turns.lead[1]!.last) };
}

export function setFiles(value: string[]) {
  files = value;
}

export function setExportReply(
  value: { text: string; isError?: boolean; meta?: Record<string, unknown> } | undefined,
) {
  exportReply = value;
}
