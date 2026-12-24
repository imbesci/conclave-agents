/** Review grid feature tools (`grids.list`, `grids.read`) and windowed `room_files.read` for big documents. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENTS } from "@conclave/agent-defs";

import { CoreClient, createConclaveModels, McpBridge, MemoryState, runHarness } from "../src/index.ts";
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
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-grids-")),
  };
}

describe("review grids tools and role scope", () => {
  it("gives grids.list and grids.read to lead, analyst and reviewer, and not to researcher or extractor", () => {
    for (const role of ["lead", "analyst", "reviewer"] as const) {
      expect(AGENTS[role].tools).toEqual(expect.arrayContaining(["grids.list", "grids.read"]));
    }
    expect(AGENTS.lead.directTools).toEqual(expect.arrayContaining(["grids.list", "grids.read"]));
    expect(AGENTS.researcher.tools).not.toContain("grids.list");
    expect(AGENTS.extractor.tools).not.toContain("grids.read");
  });

  it("runs grids__list and grids__read through CoreClient.taskCall over HTTP", async () => {
    core.gridCalls.length = 0;
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("grids__list", { query: "Loan" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("grids__read", { grid_id: "grd_1", questions: ["Leverage"], only: "flagged", from_file: 0 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Loan A has 4.5x leverage (grd_1#abc1234567).")]),
    ]);
    const task = core.root("lead");
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Check flagged leverage terms in our loan grid", workflowId: `wf-${task.task_id}` },
      d,
    );
    expect(out).toMatchObject({ kind: "done" });
    expect(core.gridCalls).toEqual([
      { task: task.task_id, action: "list", body: { query: "Loan" } },
      {
        task: task.task_id,
        action: "read",
        body: { grid_id: "grd_1", questions: ["Leverage"], only: "flagged", from_file: 0 },
      },
    ]);
    const steps = await d.steps.listSteps(task.task_id);
    expect(steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool: "grids.list", status: "done", detail: "1 grid" }),
        expect.objectContaining({ tool: "grids.read", status: "done", detail: "1 file" }),
      ]),
    );
  });

  it("passes page range, sheet, and from_section through room_files__read in an extractor background run", async () => {
    core.roomFileReads.length = 0;
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("room_files__read", {
            artifact_id: "art_big",
            page: 900,
            to_page: 905,
            sheet: "Debt",
            from_section: 120,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("submit_result", {
            answers: [
              {
                question: "q1",
                stated: true,
                value: "4.5x",
                confidence: "high",
                sources: [{ quote: "Leverage shall not exceed 4.50 to 1.00", page: 900 }],
              },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const task = core.root("extractor");
    task.purpose = "grid.row";
    task.purpose_ref = "grn_1";
    task.result_schema = {
      type: "object",
      properties: { answers: { type: "array" } },
      required: ["answers"],
    };
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Answer q1 about art_big", workflowId: `wf-${task.task_id}` },
      d,
    );
    expect(out).toMatchObject({ kind: "done", result: { answers: [{ question: "q1", value: "4.5x" }] } });
    expect(core.roomFileReads).toEqual([
      {
        task: task.task_id,
        body: { artifact_id: "art_big", page: 900, to_page: 905, sheet: "Debt", from_section: 120 },
      },
    ]);
  });
});
