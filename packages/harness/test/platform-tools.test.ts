/** Tools that use Conclave itself for the person (`conclave.find_work`, `conclave.needs_me`). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AGENTS } from "@conclave/agent-defs";

import { CoreClient, createConclaveModels, McpBridge, MemoryState, runHarness } from "../src/index.ts";
import { REPLAY_SAFE_TOOLS } from "../src/extension.ts";
import { FakeCore } from "./fakes.ts";

const TOOLS = ["conclave.find_work", "conclave.needs_me"];
let core: FakeCore;
beforeAll(async () => {
  core = await new FakeCore().start();
});
afterAll(() => core.stop());

it("belongs to the lead, and to no role that runs in the background", () => {
  expect(AGENTS.lead.tools).toEqual(expect.arrayContaining(TOOLS));
  for (const role of ["extractor", "checker", "watcher"] as const) {
    for (const tool of TOOLS) expect(AGENTS[role].tools).not.toContain(tool);
  }
  for (const tool of TOOLS) expect(REPLAY_SAFE_TOOLS.has(tool)).toBe(true);
});

it("sends core only the search, and passes a refusal on to the model", async () => {
  const state = new MemoryState();
  const models = createConclaveModels("faux");
  models.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("conclave__find_work", { query: "falcon", limit: 2 })], { stopReason: "toolUse" }),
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
      expect.objectContaining({ tool: "conclave.find_work", status: "done", detail: "1 result", label: "Search your rooms: falcon" }),
      expect.objectContaining({ tool: "conclave.needs_me", status: "failed" }),
    ]),
  );
});
