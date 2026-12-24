/** Background runs: a feature asks, the agent answers with JSON, and the room never hears about it. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { obj, str } from "@earendil-works/pi-schema";

import { CoreClient, createConclaveModels, FEATURE_TOOLS, McpBridge, MemoryState, runHarness } from "../src/index.ts";
import { sampleFor } from "../src/models.ts";
import { FakeCore } from "./fakes.ts";

const SCHEMA = {
  type: "object",
  properties: { value: { type: "number" }, note: { type: "string" } },
  required: ["value"],
};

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
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-bg-")),
  };
}

function background() {
  const task = core.root("researcher");
  task.purpose = "grid";
  task.purpose_ref = "cell-1";
  task.result_schema = SCHEMA;
  return task;
}

const run = (d: ReturnType<typeof deps>, id: string) =>
  runHarness({ rootTaskId: id, prompt: "What is the headroom?", workflowId: `wf-${id}` }, d);

describe("background runs", () => {
  it("ends when the agent submits, and returns exactly what it submitted", async () => {
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("submit_result", { value: 9.5, note: "p. 4" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("this turn must never run")]),
    ]);
    const task = background();
    const out = await run(d, task.task_id);
    expect(out).toMatchObject({ kind: "done", result: { value: 9.5, note: "p. 4" } });
    expect(JSON.stringify(out)).not.toContain("must never run");
  });

  it("accepts JSON written as text, and fails clearly when there is no result at all", async () => {
    const d = deps();
    d.models.faux!.setResponses([fauxAssistantMessage([fauxText('```json\n{"value": 3}\n```')])]);
    expect(await run(d, background().task_id)).toMatchObject({ kind: "done", result: { value: 3 } });

    const d2 = deps();
    d2.models.faux!.setResponses([fauxAssistantMessage([fauxText("It is about nine percent.")])]);
    expect(await run(d2, background().task_id)).toMatchObject({
      kind: "failed",
      reason: "the agent finished without submitting a result",
    });
  });

  it("streams nothing to the room and doesn't read its history, unlike a chat run", async () => {
    core.streamed.length = 0;
    core.historyAsked.length = 0;
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxText("thinking aloud"), fauxToolCall("submit_result", { value: 1 })], {
        stopReason: "toolUse",
      }),
    ]);
    const task = background();
    await run(d, task.task_id);
    expect(core.streamed).not.toContain(task.task_id);
    expect(core.historyAsked).not.toContain(task.task_id);

    const d2 = deps();
    d2.models.faux!.setResponses([fauxAssistantMessage([fauxText("Hello")])]);
    const chat = core.root("researcher");
    expect(await run(d2, chat.task_id)).not.toHaveProperty("result");
    expect(core.streamed).toContain(chat.task_id);
    expect(core.historyAsked).toContain(chat.task_id);
  });

  it("fetches only scoped room context (no memories, skills, or unscoped files) for background runs", async () => {
    core.memoriesAsked.length = 0;
    core.skillsAsked.length = 0;
    core.roomFilesAsked.length = 0;
    core.memories = [
      {
        memory_id: "mem_secret_1",
        title: "Confidential Deal Note",
        body: "TOP_SECRET_PINNED_MEM_CONTENT",
        created_by: "ana",
      },
    ];
    core.skills = [
      {
        skill_id: "skl_1",
        slug: "credit-check",
        scope: "global",
        kind: "skill",
        name: "Credit Check",
        description: "Checklist",
        instructions: "Check covenants",
        preferred_role: "lead",
        tags: [],
      },
    ];
    core.roomFiles = [{ artifact_id: "art_1", name: "deal.pdf", kind: "pdf" }];

    try {
      // Extractor-style background task scoped only to room_files.*
      const bg = background();
      bg.purpose = "grid.row";
      bg.scope = ["room_files.search", "room_files.read"];
      const d1 = deps();
      d1.models.faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("submit_result", { value: 4.5 })], { stopReason: "toolUse" }),
      ]);
      expect(await run(d1, bg.task_id)).toMatchObject({ kind: "done", result: { value: 4.5 } });
      expect(core.memoriesAsked).not.toContain(bg.task_id);
      expect(core.skillsAsked).not.toContain(bg.task_id);
      expect(core.roomFilesAsked).toContain(bg.task_id);

      // Verifier-style background task with empty scope fetches none of memories/skills/room-files
      const bgEmpty = background();
      bgEmpty.purpose = "verification";
      bgEmpty.scope = [];
      const d2 = deps();
      d2.models.faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("submit_result", { value: 1 })], { stopReason: "toolUse" }),
      ]);
      expect(await run(d2, bgEmpty.task_id)).toMatchObject({ kind: "done", result: { value: 1 } });
      expect(core.memoriesAsked).not.toContain(bgEmpty.task_id);
      expect(core.skillsAsked).not.toContain(bgEmpty.task_id);
      expect(core.roomFilesAsked).not.toContain(bgEmpty.task_id);

      // Chat run still fetches memories, skills, and room files
      const chat = core.root("researcher");
      const d3 = deps();
      d3.models.faux!.setResponses([fauxAssistantMessage([fauxText("Done")])]);
      expect(await run(d3, chat.task_id)).toMatchObject({ kind: "done" });
      expect(core.memoriesAsked).toContain(chat.task_id);
      expect(core.skillsAsked).toContain(chat.task_id);
      expect(core.roomFilesAsked).toContain(chat.task_id);
    } finally {
      core.memories = [];
      core.skills = [];
      core.roomFiles = [];
    }
  });

  it("the offline planner can fill any schema a feature asks for", () => {
    expect(
      sampleFor({
        type: "object",
        required: ["rating", "cells", "ok"],
        properties: {
          rating: { enum: ["low", "high"] },
          ok: { type: "boolean" },
          cells: { type: "array", minItems: 1, items: { type: "object", required: ["n"], properties: { n: { type: "integer", minimum: 2 } } } },
        },
      }),
    ).toEqual({ rating: "low", ok: false, cells: [{ n: 2 }] });
  });
});

describe("feature tools", () => {
  it("run with the conversation's task, record their labels, and reach only roles that list them", async () => {
    const calls: unknown[] = [];
    FEATURE_TOOLS.push({
      name: "crm.get",
      description: "Look up a client",
      parameters: obj({ id: str({ description: "Client id" }) }),
      replay: "safe",
      label: (a) => `Look up ${String(a.id)}`,
      run: async ({ task }, args) => {
        calls.push([task.taskId, task.role, args]);
        return { value: { name: "Northwind" }, detail: "1 client", labelIds: [7], artifactIds: ["art_1"] };
      },
    });
    try {
      const d = deps();
      d.models.faux!.setResponses([
        fauxAssistantMessage([fauxToolCall("crm__get", { id: "c1" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Northwind")]),
      ]);
      const task = core.root("researcher");
      expect(await run(d, task.task_id)).toMatchObject({ kind: "done", artifacts: ["art_1"] });
      expect(calls).toEqual([[task.task_id, "researcher", { id: "c1" }]]);
      const steps = await d.steps.listSteps(task.task_id);
      expect(steps).toMatchObject([{ tool: "crm.get", label: "Look up c1", status: "done", detail: "1 client" }]);
    } finally {
      FEATURE_TOOLS.pop();
    }
  });
});
