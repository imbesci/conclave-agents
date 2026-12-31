import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { AGENTS } from "@conclave/agent-defs";
import { describe, expect, it } from "vitest";
import { conclaveExtension, ConclaveSeen } from "../../../src/index.ts";
import { sandbox, deps, say, use, piece, statusOf, run } from "./setup.ts";

describe("a file only the subagent has", () => {
  it("can be copied by the lead, as itself, with its labels", async () => {
    const { out, childTasks, task, turns, d } = await run((t) =>
      t.n === 0
        ? use(piece())
        : t.n === 1
          ? use(["sandbox__copy_from_subagent", { subagent: statusOf(t.last).subagent, paths: ["raw.csv"] }])
          : say("All in."),
    );
    expect(sandbox.calls).toEqual([
      {
        tool: "copy_from_subagent",
        task: task.task_id,
        args: { subagent: childTasks[0]!.task_id, paths: ["raw.csv"] },
      },
    ]);
    expect(out).toMatchObject({ kind: "done" });
    const storage = await openNodeJsonlStorage(join(d.harnessDir, task.task_id), BACKGROUND_CONTEXT, {
      readOnly: true,
    });
    const reader = await Harness.open(
      storage,
      { models: d.models.models, registry: createRegistry(), readOnly: true },
      BACKGROUND_CONTEXT,
    );
    try {
      const lead = await reader.root(BACKGROUND_CONTEXT);
      expect((await reader.snapshot(ConclaveSeen, lead.id, BACKGROUND_CONTEXT))?.labelIds).toEqual([11]);
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }
    expect(turns.lead[0]!.system).toContain("`sandbox__copy_from_subagent`");
  });
});

describe("the delegate tool", () => {
  it("offers a lead no turn number and no way to widen", () => {
    const d = deps();
    const { toolsFor } = conclaveExtension([], {
      core: d.core,
      bridge: d.bridge,
      parks: d.parks,
      workflowId: "wf",
    });
    const tool = toolsFor("lead", ["store1.*"]).find((t) => t.name === "delegate")!;
    const { properties, required } = tool.parameters as { properties: object; required: string[] };
    expect(Object.keys(properties).sort()).toEqual([
      "allowed_tools",
      "continue",
      "deliverables",
      "effort",
      "model",
      "preload_tools",
      "seed_paths",
      "size",
      "task",
      "title",
    ]);
    expect(required.sort()).toEqual(["task", "title"]);
    expect(AGENTS.subagent.maxTurns).toBe(25);
  });
});
