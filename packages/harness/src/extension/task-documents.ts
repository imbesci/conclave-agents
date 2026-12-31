import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, type Tx, type ConversationId, defineSignal } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

export type ConclaveTaskDoc = {
  taskId: string;
  rootTaskId: string;
  role: string;
  spaceId: string;
  requestedBy: string;
  parentTaskId?: string;
  delegateTaskId?: string;
  title?: string;
  brief?: string;
  startedAt?: string;
  deliverables?: string[];
};

export const ConclaveTask = defineDoc<ConclaveTaskDoc>({
  kind: "conclave.task",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    taskId: "",
    rootTaskId: "",
    role: "",
    spaceId: "",
    requestedBy: "",
  }),
  checkpointWhen: () => true,
});

export const ConclaveSeen = defineDoc<{
  labelIds: number[];
  artifacts: string[];
  files?: Record<string, string>;
  result?: JsonValue;
  asked?: string;
  stopped?: string;
}>({
  kind: "conclave.seen",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ labelIds: [], artifacts: [] }),
  checkpointWhen: () => false,
});
type Seen = {
  labelIds?: readonly number[];
  artifacts?: readonly string[];
  files?: Readonly<Record<string, string>>;
};
export async function addSeen(
  tx: Tx,
  conversationId: ConversationId,
  { labelIds, artifacts, files }: Seen,
): Promise<void> {
  const seen = await tx.doc(ConclaveSeen, conversationId);
  for (const id of labelIds ?? []) if (!seen.labelIds.includes(id)) seen.labelIds.push(id);
  for (const id of artifacts ?? []) if (!seen.artifacts.includes(id)) seen.artifacts.push(id);
  if (files && Object.keys(files).length) seen.files = { ...seen.files, ...files };
}

export const ApprovalDecided = defineSignal({
  name: "conclave.approval",
  version: 1,
  schema: obj({ status: str() }),
});
