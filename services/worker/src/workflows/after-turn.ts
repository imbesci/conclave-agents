import type { SessionTitleOutcome, MemoryExtractOutcome } from "@conclave/harness";
import { titleSession, extractTurnMemory } from "./activities.ts";

export type SessionTitleWorkflowInput = {
  rootTaskId: string;
  prompt: string;
  modelId?: string;
};

export type MemoryExtractWorkflowInput = {
  rootTaskId: string;
  userText: string;
  steerId?: string;
  sourceMessageId?: string;
  steers?: { steerId?: string; messageId?: string; text: string }[];
  extractKey?: string;
  modelId?: string;
};

export async function sessionTitle(input: SessionTitleWorkflowInput): Promise<SessionTitleOutcome> {
  return titleSession(input);
}

export async function extractMemory(input: MemoryExtractWorkflowInput): Promise<MemoryExtractOutcome> {
  return extractTurnMemory(input);
}
