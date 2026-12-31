import type { CoreClient } from "../core/client/client.ts";
import type { ConclaveModels } from "../models/types.ts";

export type SessionTitleInput = {
  rootTaskId: string;
  prompt: string;
  modelId?: string;
};

export type SessionTitleDeps = {
  core: CoreClient;
  models: ConclaveModels;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type SessionTitleOutcome =
  | { status: "updated"; title: string }
  | { status: "unchanged"; title: string }
  | { status: "skipped"; reason: string };
