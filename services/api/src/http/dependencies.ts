import type { CoreClient, ParkStore, StepStore, SteerStore, McpBridge } from "@conclave/harness";
import type { Client } from "@temporalio/client";

export type Deps = {
  core: CoreClient;
  temporal: Client;
  parks: ParkStore;
  steps?: StepStore;
  steers?: SteerStore;
  bridge?: Pick<McpBridge, "call">;
  checkCaller: (h: string | undefined) => Promise<boolean>;
};
