import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENTS } from "@conclave/agent-defs";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CoreClient, createConclaveModels, McpBridge, MemoryState, runHarness } from "../../src/index.ts";
import { FakeCore } from "../fakes/core.ts";

let core: FakeCore;
beforeAll(async () => {
  core = await new FakeCore().start();
});
afterAll(() => core.stop());
beforeEach(() => {
  core.monitorCalls.length = 0;
  core.monitorReplies.length = 0;
});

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
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-mon-")),
  };
}

const run = (d: ReturnType<typeof deps>, id: string) =>
  runHarness(
    { rootTaskId: id, prompt: "Tell me if Northwind's headroom drops below 10%", workflowId: `wf-${id}` },
    d,
  );

const HEADROOM = {
  name: "Northwind headroom",
  subjects: ["Northwind Logistics"],
  figures: [{ name: "Covenant headroom" }],
  conditions: [{ type: "below", limit: "10%" }],
};

describe("monitor tools", () => {
  it("creates one with sensible timing, tells the model how it stands, and logs it in plain words", async () => {
    const d = deps();
    core.monitorReplies.push({
      status: 201,
      data: {
        monitor_id: "mon_9",
        name: "Northwind headroom",
        state: "confirm",
        link: "/monitors/mon_9",
        needs_confirmation: true,
      },
    });
    let heard = "";
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("monitors__create", HEADROOM)], { stopReason: "toolUse" }),
      (context) => {
        heard = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage([fauxText("Press Start on [the monitor](/monitors/mon_9).")]);
      },
    ]);
    const task = core.root("lead");
    expect(await run(d, task.task_id)).toMatchObject({ kind: "done" });

    const [call] = core.monitorCalls;
    expect(call).toMatchObject({
      method: "POST",
      path: `/v1/tasks/${task.task_id}/monitors`,
      body: { ...HEADROOM, schedule: { every: "weekday" }, on_changes: ["files", "documents", "data"] },
    });
    expect(call!.body.call_id).toBeTruthy();
    expect(heard).toContain("/monitors/mon_9");
    expect(heard).toContain("needs_confirmation");
    expect(await d.steps.listSteps(task.task_id)).toMatchObject([
      {
        tool: "monitors.create",
        label: "Set up monitor: Northwind headroom",
        status: "done",
        detail: "Waiting for the person to confirm",
      },
    ]);
  });

  it("keeps the timing the person asked for, and lets the model correct a refused argument", async () => {
    const d = deps();
    core.monitorReplies.push({
      status: 400,
      data: { detail: "condition 1: “low” isn't a limit; write something like 10%" },
    });
    let heard = "";
    const timed = { ...HEADROOM, schedule: { every: "week", day: 1, time: "09:00" } };
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("monitors__create", { ...timed, conditions: [{ type: "below", limit: "low" }] })],
        {
          stopReason: "toolUse",
        },
      ),
      (context) => {
        heard = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage([fauxToolCall("monitors__create", timed)], { stopReason: "toolUse" });
      },
      fauxAssistantMessage([fauxText("Done")]),
    ]);
    const task = core.root("lead");
    expect(await run(d, task.task_id)).toMatchObject({ kind: "done" });
    expect(heard).toContain("isn't a limit");
    expect(core.monitorCalls.map((c) => c.body.conditions[0].limit)).toEqual(["low", "10%"]);
    expect(core.monitorCalls[1]!.body).toMatchObject({ schedule: { every: "week", day: 1, time: "09:00" } });
    expect(core.monitorCalls[1]!.body.on_changes).toBeUndefined();
  });

  it("lists and pauses", async () => {
    const d = deps();
    core.monitorReplies.push(
      {
        status: 200,
        data: {
          monitors: [
            {
              monitor_id: "mon_1",
              name: "N",
              state: "watching",
              link: "/monitors/mon_1",
              latest: [],
              breaches: 0,
            },
          ],
          label_ids: [4],
        },
      },
      { status: 200, data: { monitor_id: "mon_1", name: "N", state: "paused", link: "/monitors/mon_1" } },
    );
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("monitors__list", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("monitors__pause", { monitor_id: "mon_1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Paused")]),
    ]);
    const task = core.root("lead");
    expect(await run(d, task.task_id)).toMatchObject({ kind: "done" });
    expect(core.monitorCalls.map((c) => [c.method, c.path])).toEqual([
      ["GET", `/v1/tasks/${task.task_id}/monitors`],
      ["POST", `/v1/tasks/${task.task_id}/monitors/mon_1/pause`],
    ]);
  });

  it("belongs to the lead alone, and a watcher can only read", () => {
    const withMonitors = Object.values(AGENTS).filter((a) => a.tools.some((t) => t.startsWith("monitors.")));
    expect(withMonitors.map((a) => a.role)).toEqual(["lead"]);
    expect(AGENTS.watcher.tools.every((t) => /\.(search|get|aggregate|query|read)$/.test(t))).toBe(true);
  });
});
