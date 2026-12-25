/** Agent scenario calculator tools: role access, self-correction on validation errors, read/update, and taint propagation. */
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

function deps() {
  const state = new MemoryState();
  return {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({}),
    models: createConclaveModels("faux"),
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-sc-")),
  };
}

describe("scenario agent tools", () => {
  it("names other tools as the model sees them, in every feature tool", () => {
    const text = JSON.stringify(FEATURE_TOOLS.map((t) => [t.description, t.parameters]));
    for (const t of FEATURE_TOOLS) expect(text).not.toContain(t.name);
  });

  it("refuses an empty calculator id instead of asking for the list of calculators", async () => {
    const asked: string[] = [];
    const stub = { taskCall: async (_t: string, _m: string, path: string) => (asked.push(path), {}) } as unknown as CoreClient;
    const task = { taskId: "t1", rootTaskId: "t1", role: "lead", spaceId: "sp1", requestedBy: "ana" };
    for (const name of ["scenarios.read", "scenarios.update"]) {
      const tool = FEATURE_TOOLS.find((t) => t.name === name)!;
      await expect(tool.run({ core: stub, task, callId: "c1" }, { scenario_id: "  " })).rejects.toThrow("scenario_id is empty");
    }
    expect(asked).toEqual([]);
  });

  it("exposes scenarios.* only to lead and analyst, and marks replay safety correctly", () => {
    const d = deps();
    const ext = conclaveExtension([], {
      core: d.core,
      bridge: d.bridge,
      parks: d.parks,
      steps: d.steps,
      workflowId: "wf-check",
    });
    const names = (role: string) => new Set(ext.toolsFor(role).map((t) => t.name));
    expect(names("lead").has("scenarios__list")).toBe(true);
    expect(names("lead").has("scenarios__run")).toBe(true);
    expect(names("lead").has("scenarios__create")).toBe(true);
    expect(names("lead").has("scenarios__read")).toBe(true);
    expect(names("lead").has("scenarios__update")).toBe(true);
    expect(names("analyst").has("scenarios__list")).toBe(true);
    expect(names("analyst").has("scenarios__run")).toBe(true);
    expect(names("analyst").has("scenarios__create")).toBe(true);
    expect(names("analyst").has("scenarios__read")).toBe(true);
    expect(names("analyst").has("scenarios__update")).toBe(true);
    expect(names("researcher").has("scenarios__list")).toBe(true);
    expect(names("researcher").has("scenarios__read")).toBe(true);
    expect(names("researcher").has("scenarios__run")).toBe(true);
    expect(names("researcher").has("scenarios__create")).toBe(false);
    expect(names("reviewer").has("scenarios__list")).toBe(true);
    expect(names("reviewer").has("scenarios__run")).toBe(true);
    expect(names("reviewer").has("scenarios__create")).toBe(false);

    expect(isReplaySafe("store1.query")).toBe(true);
    expect(isReplaySafe("scenarios.list")).toBe(true);
    expect(isReplaySafe("scenarios.run")).toBe(true);
    expect(isReplaySafe("scenarios.create")).toBe(false);
    expect(isReplaySafe("scenarios.update")).toBe(false);
    expect(agent("lead").tools).toContain("store1.query");
    expect(agent("researcher").tools).toContain("store1.query");
    expect(agent("reviewer").tools).toContain("store1.query");
    expect(agent("checker").tools).toContain("store1.query");
  });

  it("promotes scenarios__list and scenarios__run eagerly when discoverable calculators exist, and blocks all scenarios.* when disabled", async () => {
    const d = deps();
    const eagerExt = conclaveExtension([], {
      core: d.core,
      bridge: d.bridge,
      parks: d.parks,
      steps: d.steps,
      workflowId: "wf-eager",
      deferTools: true,
      hasDiscoverableCalculators: true,
    });
    const leadTools = eagerExt.toolsFor("lead");
    expect(leadTools.find((t) => t.name === "scenarios__list")?.deferred).toBeUndefined();
    expect(leadTools.find((t) => t.name === "scenarios__run")?.deferred).toBeUndefined();
    expect(leadTools.find((t) => t.name === "scenarios__create")?.deferred).toBe(true);

    const disabledExt = conclaveExtension([], {
      core: d.core,
      bridge: d.bridge,
      parks: d.parks,
      steps: d.steps,
      workflowId: "wf-disabled",
      disabledToolPatterns: ["scenarios.*"],
    });
    const disabledNames = new Set(disabledExt.toolsFor("lead").map((t) => t.name));
    expect(disabledNames.has("scenarios__list")).toBe(false);
    expect(disabledNames.has("scenarios__run")).toBe(false);
    expect(disabledNames.has("scenarios__create")).toBe(false);

    // End-to-end scenarios__list and scenarios__run call via runHarness
    core.taskCalculators = [
      {
        source: "library",
        calc_id: "clc_1",
        slug: "fund-net-irr",
        scope: "division",
        scope_label: "Division: Credit",
        version: 1,
        title: "Fund Net IRR",
        when_to_use: "Use for Credit fund net LP returns",
      },
    ];
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("scenarios__list", { query: "fund" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("scenarios__run", { slug: "fund-net-irr", inputs: { gross_return: 15 } })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Net LP return is 12.40% per Credit Fund Net IRR v1.")]),
    ]);
    const task = core.root("lead");
    const res = await runHarness({ rootTaskId: task.task_id, prompt: "Calculate Fund IV net IRR", workflowId: "wf-run-1" }, d);
    expect(res.kind).toBe("done");
    expect(core.scenarioRuns.some((r) => r.slug === "fund-net-irr")).toBe(true);
    core.taskCalculators = [];
  });

  it("lets lead self-correct a 422 formula error, then read and update to v2 with artifacts propagated", async () => {
    const d = deps();
    core.scenarioErrorOnce = {
      status: 422,
      detail: {
        message: "formulas.cover: unknown name `ebitdaa`; did you mean `ebitda`?",
        problems: ["formulas.cover: unknown name `ebitdaa`; did you mean `ebitda`?"],
      },
    };
    const doc = {
      title: "Northwind Rate Shock",
      inputs: [{ name: "ebitda", type: "currency", unit: "$m", default: 80 }],
      formulas: [{ name: "cover", formula: "ebitda / 22.5", format: "multiple" }],
      outputs: ["cover"],
    };
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("scenarios__create", { document: doc })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("scenarios__create", { document: doc, note: "Fixed typo" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Built the Northwind Rate Shock calculator.")]),
    ]);
    const task = core.root("lead");
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "Build a rate shock model", workflowId: "wf-sc-1" }, d);
    expect(out.kind).toBe("done");
    if (out.kind === "done") {
      expect(out.artifacts.length).toBe(1);
      const scId = out.artifacts[0]!;
      expect(scId).toMatch(/^art_sc_/);

      // Now read and update in a follow-up task
      const d2 = deps();
      d2.models.faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("scenarios__read", { scenario_id: scId })], { stopReason: "toolUse" }),
        fauxAssistantMessage(
          [fauxToolCall("scenarios__update", { scenario_id: scId, title: "Northwind Rate Shock v2", note: "Renamed" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Updated to v2.")]),
      ]);
      const task2 = core.root("analyst");
      const out2 = await runHarness(
        { rootTaskId: task2.task_id, prompt: "Update the calculator title", workflowId: "wf-sc-2" },
        d2,
      );
      expect(out2.kind).toBe("done");
      if (out2.kind === "done") {
        expect(out2.artifacts.length).toBe(1);
        const v2 = core.scenarios.get(out2.artifacts[0]!);
        expect(v2?.version).toBe(2);
        expect(v2?.title).toBe("Northwind Rate Shock v2");
      }
    }
    const steps = await d.steps.listSteps(task.task_id);
    expect(steps.some((s) => s.status === "failed" && s.error?.includes("did you mean `ebitda`"))).toBe(true);
    expect(steps.some((s) => s.status === "done" && s.tool === "scenarios.create")).toBe(true);
  });
});
