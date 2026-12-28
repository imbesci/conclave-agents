/** Queued runs wait in core while Temporal is away, and a run that Temporal refuses isn't tried for a day. */
import type { Client } from "@temporalio/client";
import { expect, it, vi } from "vitest";

import type { CoreClient, ParkStore } from "@conclave/harness";
import { launchOnce, runLauncher } from "../src/launcher.ts";

const run = { launch_id: "lnc_1", task_id: "t_1", prompt: "Go" };
const grpc = (code: number) => Object.assign(new Error("no"), { code, details: "", metadata: {} });

it("claims queued runs only while Temporal answers", async () => {
  let up = false;
  const claimed: boolean[] = [];
  const core = {
    claimLaunches: async (_limit: number, queued: boolean) => (claimed.push(queued), []),
    claimApprovalWakes: async () => [],
    claimQuestionWakes: async () => [],
  } as unknown as CoreClient;
  const temporal = {
    withDeadline: (_at: number, fn: () => Promise<unknown>) => fn(),
    workflowService: { getSystemInfo: async () => (up ? {} : Promise.reject(new Error("connection refused"))) },
  } as unknown as Client;
  const stop = runLauncher(core, temporal, {} as ParkStore);
  await vi.waitFor(() => expect(claimed).toEqual([false]));
  up = true;
  await vi.waitFor(() => expect(claimed).toEqual([false, true]), 5_000);
  stop();
});

it.each([
  [3, true],
  [14, false],
])("tells core whether the start was refused (gRPC code %i)", async (code, refused) => {
  const failed = vi.fn(async () => ({}));
  const core = { claimLaunches: async () => [run], launchFailed: failed } as unknown as CoreClient;
  const start = async () => Promise.reject(new Error("Failed to start Workflow", { cause: grpc(code) }));
  await launchOnce(core, { workflow: { start } } as unknown as Client);
  expect(failed).toHaveBeenCalledWith("lnc_1", expect.stringContaining("Failed to start"), refused);
});
