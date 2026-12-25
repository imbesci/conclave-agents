/** Agent collaborative diagram tools: role access, progressive tool_search discovery, self-correction, and CRUD. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agent } from "@conclave/agent-defs";

import {
  conclaveExtension,
  CoreClient,
  createConclaveModels,
  isReplaySafe,
  McpBridge,
  MemoryState,
  runHarness,
} from "../src/index.ts";
import { FEATURE_TOOLS } from "../src/tools/index.ts";
import { FakeCore } from "./fakes.ts";

let core: FakeCore;
beforeAll(async () => {
  core = await new FakeCore().start();
});
afterAll(() => core.stop());

function deps(extra: { toolDiscovery?: "deferred" | "eager" } = {}) {
  const state = new MemoryState();
  return {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({}),
    models: createConclaveModels("faux"),
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-dg-")),
    ...extra,
  };
}

function offeredToolNames(ctx: { messages: readonly unknown[] }): string[] {
  const names = new Set<string>();
  for (const raw of ctx.messages) {
    const m = raw as { role?: string; toolsAdded?: { name: string }[]; toolsRemoved?: string[] };
    if (m.role !== "system") continue;
    for (const t of m.toolsAdded ?? []) names.add(t.name);
    for (const r of m.toolsRemoved ?? []) names.delete(r);
  }
  return [...names].sort();
}

describe("collaborative diagram agent tools", () => {
  it("refuses empty diagram_id on read and update", async () => {
    const asked: string[] = [];
    const stub = { taskCall: async (_t: string, _m: string, path: string) => (asked.push(path), {}) } as unknown as CoreClient;
    const task = { taskId: "t1", rootTaskId: "t1", role: "lead", spaceId: "sp1", requestedBy: "ana" };
    for (const name of ["diagrams.read", "diagrams.update"]) {
      const tool = FEATURE_TOOLS.find((t) => t.name === name)!;
      await expect(tool.run({ core: stub, task, callId: "c1" }, { diagram_id: "  " })).rejects.toThrow("diagram_id is empty");
    }
    expect(asked).toEqual([]);
  });

  it("exposes write tools to lead/analyst, read-only to researcher/reviewer, and sets replay safety", () => {
    const d = deps();
    const ext = conclaveExtension([], {
      core: d.core,
      bridge: d.bridge,
      parks: d.parks,
      steps: d.steps,
      workflowId: "wf-dg-roles",
    });
    const names = (role: string) => new Set(ext.toolsFor(role).map((t) => t.name));

    for (const role of ["lead", "analyst"]) {
      expect(names(role).has("diagrams__list")).toBe(true);
      expect(names(role).has("diagrams__create")).toBe(true);
      expect(names(role).has("diagrams__read")).toBe(true);
      expect(names(role).has("diagrams__update")).toBe(true);
    }
    for (const role of ["researcher", "reviewer"]) {
      expect(names(role).has("diagrams__list")).toBe(true);
      expect(names(role).has("diagrams__read")).toBe(true);
      expect(names(role).has("diagrams__create")).toBe(false);
      expect(names(role).has("diagrams__update")).toBe(false);
    }

    expect(isReplaySafe("diagrams.list")).toBe(true);
    expect(isReplaySafe("diagrams.read")).toBe(true);
    expect(isReplaySafe("diagrams.create")).toBe(false);
    expect(isReplaySafe("diagrams.update")).toBe(false);
    expect(agent("lead").tools).toContain("diagrams.create");
  });

  it("advertises diagrams in <available_tools> and loads schemas dynamically via tool_search", async () => {
    const d = deps({ toolDiscovery: "deferred" });
    const turnTools: string[][] = [];
    let turn1System = "";
    d.models.faux!.setResponses([
      (ctx) => {
        turnTools.push(offeredToolNames(ctx));
        turn1System = JSON.stringify(ctx.messages.filter((m) => m.role === "system"));
        return fauxAssistantMessage([fauxToolCall("tool_search", { query: "diagrams whiteboard" })], {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        turnTools.push(offeredToolNames(ctx));
        return fauxAssistantMessage(
          [
            fauxToolCall("diagrams__create", {
              title: "Trade Flow",
              layout: "lr",
              nodes: [
                { id: "desk", type: "rectangle", label: "Trading Desk", color: "blue" },
                { id: "risk", type: "diamond", label: "Risk Check", color: "amber" },
              ],
              edges: [{ from: "desk", to: "risk", label: "Submit" }],
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      () => fauxAssistantMessage([fauxText("Created the collaborative Trade Flow diagram.")]),
    ]);

    const task = core.root("lead");
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Draw a trade flow diagram we can edit", workflowId: "wf-dg-ts" },
      d,
    );
    expect(out.kind).toBe("done");
    expect(turnTools[0]).toContain("tool_search");
    expect(turnTools[0]).not.toContain("diagrams__create");
    expect(turn1System).toContain("<available_tools>");
    expect(turn1System).toContain("diagrams (4 tools)");
    expect(turn1System).toContain("Excalidraw");
    expect(turnTools[1]).toContain("diagrams__create");
    expect(turnTools[1]).toContain("diagrams__update");
    if (out.kind === "done") {
      expect(out.artifacts.length).toBe(1);
      expect(out.artifacts[0]).toMatch(/^art_dg_/);
    }
  });

  it("supports 422 self-correction, list, read, and collaborative update to v2 with artifacts propagated", async () => {
    const d = deps();
    core.diagramErrorOnce = {
      status: 422,
      detail: {
        message: "edges[0]: unknown 'to' node id 'db2'",
        problems: ["edges[0]: unknown 'to' node id 'db2'"],
      },
    };
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("diagrams__create", {
            title: "Service Map",
            nodes: [{ id: "api", type: "rectangle", label: "API" }],
            edges: [{ from: "api", to: "db2" }],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("diagrams__create", {
            title: "Service Map",
            nodes: [
              { id: "api", type: "rectangle", label: "API" },
              { id: "db", type: "ellipse", label: "Postgres" },
            ],
            edges: [{ from: "api", to: "db" }],
            note: "Fixed target node id",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Service Map is ready.")]),
    ]);

    const task = core.root("lead");
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "Draw service map", workflowId: "wf-dg-1" }, d);
    expect(out.kind).toBe("done");
    if (out.kind !== "done") return;
    const dgId = out.artifacts[0]!;
    expect(dgId).toMatch(/^art_dg_/);

    const d2 = deps();
    d2.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("diagrams__list", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("diagrams__read", { diagram_id: dgId })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [
          fauxToolCall("diagrams__update", {
            diagram_id: dgId,
            add_nodes: [{ id: "cache", type: "rectangle", label: "Redis Cache", color: "green" }],
            add_edges: [{ from: "api", to: "cache", label: "Read-through" }],
            note: "Added cache tier",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Added Redis Cache to v2.")]),
    ]);
    const task2 = core.root("lead");
    const out2 = await runHarness(
      { rootTaskId: task2.task_id, prompt: "Add a Redis cache node", workflowId: "wf-dg-2" },
      d2,
    );
    expect(out2.kind).toBe("done");
    if (out2.kind === "done") {
      expect(out2.artifacts.length).toBe(1);
      const v2 = core.diagrams.get(out2.artifacts[0]!);
      expect(v2?.version).toBe(2);
      expect(v2?.summary.node_count).toBe(3);
      expect(v2?.summary.edge_count).toBe(2);
    }

    const steps = await d.steps.listSteps(task.task_id);
    expect(steps.some((s) => s.status === "failed" && s.error?.includes("unknown 'to' node id 'db2'"))).toBe(true);
    expect(steps.some((s) => s.status === "done" && s.tool === "diagrams.create")).toBe(true);
  });

  it("propagates IFC labelIds from diagrams__list and forwards expected_version on diagrams__update (M1, M6)", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const stub = {
      taskCall: async (_t: string, method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body });
        if (method === "GET") {
          return { diagrams: [{ diagram_id: "art_dg_1", title: "Secret Map" }], count: 1, label_ids: [13, 42] };
        }
        return {
          diagram_id: "art_dg_2",
          artifact_id: "art_dg_2",
          series_id: "art_dg_1",
          version: 2,
          title: "Secret Map",
          url: "/diagrams/art_dg_2",
          label_ids: [13, 42],
        };
      },
    } as unknown as CoreClient;
    const task = { taskId: "t1", rootTaskId: "t1", role: "lead", spaceId: "sp1", requestedBy: "ana" };

    const listTool = FEATURE_TOOLS.find((t) => t.name === "diagrams.list")!;
    const listOut = await listTool.run({ core: stub, task, callId: "c_list" }, {});
    expect(listOut.labelIds).toEqual([13, 42]);

    const updTool = FEATURE_TOOLS.find((t) => t.name === "diagrams.update")!;
    await updTool.run(
      { core: stub, task, callId: "c_upd" },
      { diagram_id: "art_dg_1", title: "Renamed", expected_version: 1 },
    );
    expect(calls[1]?.body).toEqual({ title: "Renamed", expected_version: 1 });
  });

  it("scripted offline demo discovers and draws a collaborative diagram via tool_search", async () => {
    const state = new MemoryState();
    const task = core.root("lead");
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Draw a diagram of the architecture", workflowId: "wf-dg-scripted" },
      {
        core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
        bridge: new McpBridge({}),
        models: createConclaveModels("scripted"),
        leases: state,
        parks: state,
        steps: state,
        steers: state,
        toolDiscovery: "deferred",
        harnessDir: mkdtempSync(join(tmpdir(), "conclave-dg-scripted-")),
      },
    );
    expect(out.kind).toBe("done");
    if (out.kind === "done") {
      expect(out.artifacts.some((id) => id.startsWith("art_dg_"))).toBe(true);
    }
  });
});
