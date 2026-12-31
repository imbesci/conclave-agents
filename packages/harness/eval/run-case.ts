import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type ConclaveModels,
  CoreClient,
  McpBridge,
  MemoryState,
  runHarness,
  type RunOutcome,
} from "../src/index.ts";
import { FakeCore } from "../test/fakes/core.ts";
import type { Case } from "./cases.ts";
import type { StandInServers } from "./stand-in-servers.ts";

export type Result = {
  id: string;
  ok: boolean;
  why: string;
  calls: string[];
  searches: string[];
  answer: string;
  tokens: number;
};

export type CaseSetup = { up: StandInServers; models: () => ConclaveModels; budgetMs?: number };

function givenConnectors(url: string) {
  const connector = {
    access_mode: "read_only",
    enabled: true,
    rollout_scope: "global",
    catalog_version: 1,
  };
  return [
    {
      ...connector,
      server_id: "netsuite",
      display_name: "NetSuite",
      description: "Accounts payable: supplier invoices, bills and payments",
      auth_type: "none",
      url,
    },
    {
      ...connector,
      server_id: "outlook",
      display_name: "Outlook",
      description: "The person's own mail and calendar",
      auth_type: "user_oauth",
      url,
    },
  ];
}

function whyWrong(c: Case, out: RunOutcome, calls: string[], answer: string): string[] {
  const why: string[] = [];
  if (out.kind !== "done") why.push(answer);
  if (c.want.length && !c.want.some((w) => calls.some((t) => t === `sub:${w}` || (!c.bySubagent && t === w))))
    why.push(`never called ${c.want.join(" or ")}`);
  for (const t of c.avoid ?? []) if (calls.some((x) => x.replace("sub:", "") === t)) why.push(`called ${t}`);
  if (c.idle && calls.length) why.push(`called ${calls.join(", ")}`);
  if (c.says && !c.says.test(answer)) why.push(`the answer doesn't say ${c.says}`);
  return why;
}

async function judge(c: Case, out: RunOutcome, state: MemoryState, taskId: string): Promise<Result> {
  const steps = await state.listSteps(taskId);
  const calls = steps
    .filter((s) => s.tool !== "tool_search")
    .map((s) => (s.taskId === taskId ? "" : "sub:") + s.tool);
  const searches = steps
    .filter((s) => s.tool === "tool_search")
    .map((s) => `${s.argsPreview} -> ${s.detail}`);
  const answer = out.kind === "done" ? out.text : `[${out.kind}] ${"reason" in out ? out.reason : ""}`;
  const why = whyWrong(c, out, calls, answer);
  const usage = "usage" in out ? out.usage : undefined;
  return {
    id: c.id,
    ok: !why.length,
    why: why.join("; "),
    calls,
    searches,
    answer,
    tokens: usage?.total_tokens ?? 0,
  };
}

async function runCase(c: Case, setup: CaseSetup, core: FakeCore, dir: string): Promise<Result> {
  const { up } = setup;
  core.runtimeConfigOverride = { connectors: givenConnectors(up.get("netsuite")!.url) };
  core.roomFiles = [{ artifact_id: "art_model1", name: "model.xlsx", kind: "xlsx" }];
  const task = core.root("lead");
  task.scope = [...task.scope, "netsuite.*", "outlook.*"];
  const state = new MemoryState();
  const builtIn = [...up].filter(([s]) => s !== "netsuite").map(([s, { url }]) => [s, url]);
  const out: RunOutcome = await runHarness(
    {
      rootTaskId: task.task_id,
      prompt: c.prompt,
      workflowId: `eval-${c.id}`,
      budgetMs: setup.budgetMs ?? 240_000,
    },
    {
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      bridge: new McpBridge(Object.fromEntries(builtIn)),
      models: setup.models(),
      leases: state,
      parks: state,
      steps: state,
      steers: state,
      toolDiscovery: "deferred",
      harnessDir: dir,
    },
  );
  return await judge(c, out, state, task.task_id);
}

export async function evaluateCase(c: Case, setup: CaseSetup): Promise<Result> {
  const core = await new FakeCore().start();
  const dir = mkdtempSync(join(tmpdir(), "conclave-eval-"));
  try {
    return await runCase(c, setup, core, dir);
  } catch (err) {
    return {
      id: c.id,
      ok: false,
      why: `threw: ${err instanceof Error ? err.message : String(err)}`,
      calls: [],
      searches: [],
      answer: "",
      tokens: 0,
    };
  } finally {
    core.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
