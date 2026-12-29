/**
 * Replays recorded runs with the workflows as they are now. An approval may sleep for weeks, so a run that started under
 * older code has to go on under this one. If a recording fails here, guard the change with `patched()`; don't record it
 * anew. Before you change workflows.ts, add recordings of how it was: see record-histories.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { historyFromJSON } from "@temporalio/common/lib/proto-utils";
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from "@temporalio/worker";
import { beforeAll, describe, expect, it } from "vitest";

const HISTORIES = fileURLToPath(new URL("./histories/", import.meta.url));
const recordings = readdirSync(HISTORIES, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".json")).sort();
const read = (file: string) => JSON.parse(readFileSync(`${HISTORIES}${file}`, "utf8"));

describe("runs that started under older code", () => {
  let workflowBundle: WorkflowBundleWithSourceMap;

  beforeAll(async () => {
    workflowBundle = await bundleWorkflowCode({
      workflowsPath: fileURLToPath(new URL("../src/workflows.ts", import.meta.url)),
    });
  });

  it("are recorded", () => {
    expect(recordings.length).toBeGreaterThan(0);
  });

  it.each(recordings)("%s goes on", async (file) => {
    const id = file.split("/").at(-1)!.replace(".json", "");
    await Worker.runReplayHistory({ workflowBundle }, historyFromJSON(read(file)), id);
  });

  it("are noticed when they no longer fit", async () => {
    const file = recordings.find((f) => f.endsWith("task-done.json"))!;
    const history = JSON.parse(readFileSync(`${HISTORIES}${file}`, "utf8").replaceAll('"activate"', '"somethingElse"'));
    await expect(Worker.runReplayHistory({ workflowBundle }, historyFromJSON(history), "task-done")).rejects.toThrow();
  });
});
