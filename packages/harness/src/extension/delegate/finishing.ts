import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type ToolExecutionApi, AgentDoc } from "@earendil-works/pi-durable";
import {
  ConclaveSubagents,
  turnsTaken,
  type SubagentStatus,
  withStatus,
} from "../../delegation/subagents.ts";
import { missingDeliverables } from "../../delegation/deliverables.ts";
import type { Deps } from "../dependencies.ts";
import type { StepStatus } from "../steps/gates.ts";
import { type StepLogInfo, text } from "../steps/summaries.ts";
import { ConclaveTask, ConclaveSeen, addSeen } from "../task-documents.ts";
import { exportForSubagent } from "./exporting.ts";
import { CUT_OFF } from "./prompt.ts";
import { type DelegateCheckpoint, assistantText } from "./types.ts";

export async function finishDelegation({
  deps,
  api,
  context,
  delegateId,
  started,
  recordStep,
  settled,
}: {
  deps: Deps;
  api: ToolExecutionApi<JsonValue, DelegateCheckpoint>;
  context: Context;
  delegateId: string;
  started: { childTaskId: string; conversationId: string; startedAt?: string; notes?: string[] };
  recordStep: (
    status: StepStatus,
    info?: StepLogInfo,
  ) => { pushed: Promise<void> | undefined; saved: Promise<void> | undefined } | undefined;
  settled: { readonly value: unknown };
}) {
  const record = settled.value as {
    status: string;
    answer?: unknown;
    reason?: string;
    detail?: unknown;
  };
  const ok = record.status === "done";
  const cutOff = !ok && record.reason === "turn_limit";
  let answer = "";
  if (ok && record.answer !== undefined) {
    const entry = await api.commit((tx) => tx.entry(record.answer as never), context);
    answer = assistantText((entry as { model?: unknown[] } | undefined)?.model?.[0]);
  }
  const childConvId = Number(started.conversationId) as typeof api.conversationId;
  const child = await api.snapshot(ConclaveTask, childConvId, context).catch(() => undefined);
  const notes = [...(started.notes ?? [])];
  if (child?.taskId && (ok || cutOff)) {
    notes.push(...(await exportForSubagent(deps, child, childConvId, api, context)));
  }
  const childSeen = await api.snapshot(ConclaveSeen, childConvId, context).catch(() => undefined);
  const childLabels = childSeen?.labelIds ?? [];
  const childArtifacts = childSeen?.artifacts ?? [];
  const passedOn = ok || cutOff ? childArtifacts : [];
  const withheld = childArtifacts.length - passedOn.length;
  const names = Object.fromEntries(
    Object.entries(childSeen?.files ?? {}).filter(([id]) => passedOn.includes(id)),
  );
  const usable = ok || passedOn.length > 0;
  const childAgent = await api.snapshot(AgentDoc, childConvId, context).catch(() => undefined);
  const stopped = record.reason ?? record.status;
  const whyFailed = usable
    ? stopped
    : (deps.explainFailure?.(stopped, record.detail, childAgent?.model) ?? stopped);
  const turns = await api.commit(async (tx) => {
    await addSeen(tx, api.conversationId, {
      labelIds: childLabels,
      artifacts: passedOn,
      files: names,
    });
    const { byTask } = await tx.doc(ConclaveSubagents, api.conversationId);
    byTask[started.childTaskId] = {
      conversationId: started.conversationId,
      delegateId,
      ...(withheld ? { withheld: true } : {}),
    };
    return turnsTaken(tx, childConvId);
  }, context);
  const missing = missingDeliverables(child?.deliverables, childSeen?.files);
  const since = Date.parse(started.startedAt ?? "");
  const status: SubagentStatus = {
    subagent: started.childTaskId,
    outcome: ok ? "answered" : cutOff ? "turn_limit" : "failed",
    turns_used: turns,
    ...(typeof childAgent?.maxTurns === "number" ? { turn_limit: childAgent.maxTurns } : {}),
    ...(Number.isFinite(since) ? { wall_seconds: Math.max(0, Math.round((api.now() - since) / 1000)) } : {}),
    ...(childAgent?.thinkingLevel ? { effort: childAgent.thinkingLevel } : {}),
    ...(childAgent?.model ? { model: childAgent.model.modelId } : {}),
    exported: passedOn.map((id) => ({ artifact_id: id, ...(names[id] ? { name: names[id] } : {}) })),
    ...(child?.deliverables?.length ? { missing_deliverables: missing } : {}),
    ...(notes.length ? { notes } : {}),
  };
  const step = recordStep(usable ? "done" : "failed", cutOff ? { detail: "Ran out of turns" } : {});
  await step?.pushed;
  await deps.core.setStatus(started.childTaskId, usable ? "done" : "failed").catch(() => undefined);
  await step?.saved;
  return {
    output: text(
      withStatus(
        ok
          ? answer || "(no answer)"
          : usable
            ? CUT_OFF
            : `The subagent could not finish: ${whyFailed}` +
              (withheld
                ? `. ${withheld === 1 ? "1 partial file was" : `${withheld} partial files were`} withheld because the subagent did not finish cleanly.`
                : ""),
        status,
      ),
    ),
    isError: !usable,
    details: {
      childTaskId: started.childTaskId,
      conversationId: started.conversationId,
      artifacts: passedOn,
    },
  };
}
