import { defineDoc, type Tx, type ConversationId } from "@earendil-works/pi-durable";

export type FinishedSubagent = { conversationId: string; delegateId: string; withheld?: boolean };

export const ConclaveSubagents = defineDoc<{ byTask: Record<string, FinishedSubagent> }>({
  kind: "conclave.subagents",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ byTask: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export async function turnsTaken(tx: Tx, conversationId: ConversationId): Promise<number> {
  let turns = 0;
  let cursor: Awaited<ReturnType<Tx["scanEntries"]>>["next"];
  do {
    const page = await tx.scanEntries({ conversationId }, 200, cursor);
    for (const entry of page.items) {
      if (entry.conversationId !== conversationId) return turns;
      const message = entry.model?.[0];
      if (message?.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted")
        turns += 1;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return turns;
}

export type SubagentStatus = {
  subagent: string;
  outcome: "answered" | "turn_limit" | "failed";
  turns_used: number;
  turn_limit?: number;
  wall_seconds?: number;
  effort?: string;
  model?: string;
  exported: { artifact_id: string; name?: string }[];
  missing_deliverables?: string[];
  notes?: string[];
};

export function withStatus(answer: string, status: SubagentStatus): string {
  const said = answer.replace(/<(\/?)subagent_status/gi, "&lt;$1subagent_status");
  const json = JSON.stringify(status).replace(/</g, "\\u003c");
  return `${said}\n\n<subagent_status>${json}</subagent_status>`;
}
