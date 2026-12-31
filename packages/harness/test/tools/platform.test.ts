import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AGENTS } from "@conclave/agent-defs";

import { CoreClient, createConclaveModels, McpBridge, MemoryState, runHarness } from "../../src/index.ts";
import { forRun } from "../../src/extension/tool-rules/child-tools.ts";
import { NEVER_REPLAY_SAFE_TOOLS, REPLAY_SAFE_TOOLS } from "../../src/extension/tool-rules/replay.ts";
import { CORE_TOOL_MANIFEST } from "../../src/tools/manifest.ts";
import { FakeCore } from "../fakes/core.ts";

const TOOLS = ["conclave.find_work", "conclave.needs_me"];
const START = "conclave.start_session";
const MAKERS = [START, "conclave.copy_to_room", "conclave.create_grid", "conclave.post_to_room"];
const DRAFT = "conclave.save_draft";
let core: FakeCore;
beforeAll(async () => {
  core = await new FakeCore().start();
});
afterAll(() => core.stop());

it("belongs to the lead, and to no role that runs in the background", () => {
  expect(AGENTS.lead.tools).toEqual(expect.arrayContaining(TOOLS));
  for (const role of ["extractor", "checker", "watcher"] as const) {
    for (const tool of [...TOOLS, ...MAKERS, DRAFT]) expect(AGENTS[role].tools).not.toContain(tool);
  }
  for (const tool of TOOLS) expect(REPLAY_SAFE_TOOLS.has(tool)).toBe(true);
  for (const tool of [...MAKERS, DRAFT]) {
    expect(AGENTS.lead.tools).toContain(tool);
    expect(REPLAY_SAFE_TOOLS.has(tool)).toBe(false);
    expect(NEVER_REPLAY_SAFE_TOOLS.has(tool)).toBe(true);
    const model = tool.replace(".", "__");
    expect(forRun([{ name: model } as never], "child")).toEqual([]);
    const spec = CORE_TOOL_MANIFEST.find((t) => t.name === tool)!;
    const shown =
      tool === DRAFT
        ? { log_as: DRAFT, label_template: "Save a draft" }
        : { log_as: "conclave.confirm", label_template: "Ask for a confirmation" };
    expect(spec).toMatchObject({ replay: "unsafe", include_call_id: true, ...shown });
    expect(spec.body_fields).toEqual(Object.keys((spec.parameters as { properties: object }).properties));
  }
});

it("sends core only the search, and passes a refusal on to the model", async () => {
  const state = new MemoryState();
  const models = createConclaveModels("faux");
  models.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("conclave__find_work", { query: "falcon", limit: 2 })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxToolCall("conclave__needs_me", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Found [Falcon](/spaces/sp_2/messages/msg_9).")]),
  ]);
  const task = core.root("lead");
  const out = await runHarness(
    { rootTaskId: task.task_id, prompt: "Find my Falcon work", workflowId: `wf-${task.task_id}` },
    {
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      bridge: new McpBridge({}),
      models,
      leases: state,
      parks: state,
      steps: state,
      steers: state,
      harnessDir: mkdtempSync(join(tmpdir(), "conclave-platform-")),
    },
  );
  expect(out).toMatchObject({ kind: "done" });
  expect(core.platformCalls).toEqual([
    { task: task.task_id, action: "find-work", body: { query: "falcon", limit: 2 } },
    { task: task.task_id, action: "needs-me", body: {} },
  ]);
  expect(await state.listSteps(task.task_id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        tool: "conclave.find_work",
        status: "done",
        detail: "1 result",
        label: "Search your rooms: falcon",
      }),
      expect.objectContaining({ tool: "conclave.needs_me", status: "failed" }),
    ]),
  );
});

it("waits for the person before it starts a session, and logs nothing of what it is about", async () => {
  const state = new MemoryState();
  const models = createConclaveModels("faux");
  models.faux!.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("conclave__start_session", { title: "Zebra exit", brief: "Zebra price is 12" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxText("Your session is ready: [open it](/spaces/ps_7).")]),
  ]);
  const deps = {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({}),
    models,
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-start-")),
  };
  const task = core.root("lead");
  const input = {
    rootTaskId: task.task_id,
    prompt: "Start a session on Zebra",
    workflowId: `wf-${task.task_id}`,
  };
  core.platformCalls = [];
  core.streamEvents = [];
  core.toolGates.set(START, { approvalId: "apr_s", status: "approval_required" });
  expect(await runHarness(input, deps)).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
  expect(core.platformCalls).toEqual([]);

  core.toolGates.set(START, { approvalId: "apr_s", status: "approved" });
  const { piTaskId } = (await state.lookup("apr_s"))!;
  const out = await runHarness(
    { ...input, decisions: [{ approvalId: "apr_s", piTaskId, status: "approved" }] },
    deps,
  );
  core.toolGates.delete(START);
  expect(out).toMatchObject({ kind: "done" });
  const calls = core.gateCalls.filter((c) => c.tool === START);
  expect(core.platformCalls).toEqual([
    {
      task: task.task_id,
      action: "start-session",
      body: { title: "Zebra exit", brief: "Zebra price is 12", call_id: calls[0]!.call_id },
    },
  ]);
  expect(calls.every((c) => c.call_id === calls[0]!.call_id)).toBe(true);
  const steps = await state.listSteps(task.task_id);
  expect(steps).toEqual([
    expect.objectContaining({ tool: "conclave.confirm", label: "Ask for a confirmation", status: "done" }),
  ]);
  const shown = JSON.stringify([steps, core.streamEvents.filter((e) => e.kind === "activity")]);
  expect(shown).not.toMatch(/zebra|start_session/i);
});
