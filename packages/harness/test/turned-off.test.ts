/** What is turned off, the model is not told about: not in a tool, the directory in its prompt, nor in what a search says. */
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { createConclaveModels, CoreClient, McpBridge, MemoryState, type RunDeps, runHarness } from "../src/index.ts";
import { FakeCore } from "./fakes.ts";

let core: FakeCore;
beforeAll(async () => {
  core = await new FakeCore().start();
});
afterAll(() => core.stop());
beforeEach(() => {
  core.runtimeConfigOverride = {};
});

/** Everything the model gets to read in a run that searches for `queries`: prompt, tools and answers. */
async function heard(off: string[], queries: string[], where: "firm" | "task" = "task"): Promise<string> {
  const state = new MemoryState();
  const d: RunDeps & { models: ReturnType<typeof createConclaveModels> } = {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({}),
    models: createConclaveModels("faux"),
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    toolDiscovery: "deferred",
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-off-")),
  };
  const task = core.root("lead");
  if (where === "firm") core.runtimeConfigOverride = { disabled_feature_tools: off };
  else Object.assign(task, { disabled_feature_tools: off });
  const seen: string[] = [];
  d.models.faux!.setResponses([
    ...queries.map((query) => (c: unknown) => {
      seen.push(JSON.stringify(c));
      return fauxAssistantMessage([fauxToolCall("tool_search", { query })], { stopReason: "toolUse" });
    }),
    (c: unknown) => {
      seen.push(JSON.stringify(c));
      return fauxAssistantMessage([fauxText("Done.")]);
    },
  ] as never);
  const out = await runHarness({ rootTaskId: task.task_id, prompt: "Make a checklist for the closing", workflowId: `wf-off-${Math.random()}` }, d);
  expect(out.kind).toBe("done");
  return seen.join("\n");
}
const LOOK = ["pages__publish", "widgets__add", "publish an interactive web page", "artifacts"];

it("tells the model of saving on pages, and of pages and widgets, when they are on", async () => {
  const said = await heard([], LOOK);
  for (const word of ["conclave.store", "conclave:NAME", "three@", "pages__publish", "widgets__add", "web page with its own link", "they want a file", "publish a page with pages__publish"]) expect(said).toContain(word);
});

it.each(["firm", "task"] as const)("says nothing of saving on pages when that is off for the %s", async (where) => {
  const said = await heard(["pages.store"], LOOK, where);
  expect(said).toContain("Publish a complete, interactive web page");
  expect(said).not.toMatch(/conclave\.(store|me)|pages\.store|Saving on pages/i);
});

it("sends somebody who asks for an artifact on to a page, and a sketch to a diagram, only when those are on", async () => {
  const on = await heard([], ["create artifact"]);
  for (const word of ["that is a page with a link, so use pages__publish instead", "prefer diagrams__create"]) expect(on).toContain(word);
  const off = await heard(["pages.*", "diagrams.*"], ["create artifact"]);
  expect(off).toContain("Create a versioned room file");
  expect(off).not.toMatch(/pages__|diagrams__|Excalidraw/);
});

it("isn't found by what its advice mentions", async () => {
  const said = await heard([], ["change the title of the chart"]);
  expect(said).not.toContain("conclave:NAME");
  expect(said).toContain('artifacts__revise');
});

it("says nothing of the libraries for pages when those are off", async () => {
  const said = await heard(["pages.libraries"], LOOK);
  expect(said).toContain("conclave.store");
  expect(said).not.toMatch(/conclave:|three@|pdfjs|librar(y|ies) come/i);
});

it("says nothing of pages, or of widgets, when they are off", async () => {
  const noPages = await heard(["pages.*", "pages.store"], ["artifacts", "widgets__add"]);
  expect(noPages).toContain("widgets__add");
  expect(noPages).not.toMatch(/pages__|conclave\.store|web page with its own link|use pages\b/i);
  const noHome = await heard(["widgets.*"], ["artifacts", "pages__publish"]);
  expect(noHome).toContain("pages__publish");
  expect(noHome).not.toMatch(/widgets?__|\bwidgets?\b|Home page/i);
});
