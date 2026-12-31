import type { Storage } from "@earendil-works/pi-durable";
import type { CoreClient } from "../core/client/client.ts";
import type { McpBridge } from "../mcp/bridge.ts";
import type { CorrectionViolation } from "../memory/standing-corrections.ts";
import type { ConclaveModels } from "../models/types.ts";
import type { ThinkingLevel } from "../models/thinking.ts";
import type { LeaseStore, ParkStore, StepStore, SteerStore } from "../state/types.ts";

export type TaskUsageSummary = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  counted_tokens: number;
  cost_usd: number;
  latency_ms: number;
  models: Record<
    string,
    {
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      total_tokens: number;
      cost_usd: number;
    }
  >;
  token_budget?: number;
  budget_exceeded?: boolean;
};

export type RunInput = {
  rootTaskId: string;
  prompt: string;
  workflowId: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  mode?: string;
  decisions?: { approvalId: string; piTaskId: string; status: string }[];
  answers?: { questionId: string; piTaskId: string }[];
  steers?: {
    steerId: string;
    author: string;
    text: string;
    mode?: "steer" | "follow_up";
  }[];
  cancel?: boolean;
  budgetMs?: number;
};

export type RunOutcome =
  | {
      kind: "done";
      text: string;
      artifacts: string[];
      usage?: TaskUsageSummary;
      result?: unknown;
      correctionWarnings?: CorrectionViolation[];
    }
  | { kind: "failed"; reason: string; usage?: TaskUsageSummary }
  | { kind: "cancelled"; usage?: TaskUsageSummary }
  | { kind: "asleep"; wakeAt?: number; pendingApprovals: number; pendingQuestions?: number };

export type RunDeps = {
  core: CoreClient;
  bridge: McpBridge;
  models: ConclaveModels;
  leases: LeaseStore;
  parks: ParkStore;
  steps?: StepStore;
  steers?: SteerStore;
  harnessDir: string;
  heartbeat?: () => void;
  signal?: AbortSignal;
  interrupted?: AbortSignal;
  allowPartialServers?: boolean;
  toolDiscovery?: "deferred" | "eager";
  maxConcurrentSubagents?: number;
  skipFinalTaskCheck?: boolean;
  openStorage?: (dir: string) => Promise<Storage>;
};
