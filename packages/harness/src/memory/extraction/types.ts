import type { CoreClient } from "../../core/client/client.ts";
import type { ConclaveModels } from "../../models/types.ts";

export type MemoryExtractSteer = {
  steerId?: string;
  messageId?: string;
  text: string;
};

export type MemoryExtractInput = {
  rootTaskId: string;
  userText: string;
  steerId?: string;
  sourceMessageId?: string;
  steers?: readonly MemoryExtractSteer[];
  extractKey?: string;
  modelId?: string;
};

export type MemoryExtractDeps = {
  core: CoreClient;
  models: ConclaveModels;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type MemoryExtractOutcome =
  { status: "extracted"; saved: number; skipped: number } | { status: "skipped"; reason: string };
