import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type ToolExecutionApi, AgentDoc } from "@earendil-works/pi-durable";
import type { McpResult, ConclaveMeta } from "../../mcp/types.ts";
import type { Deps } from "../dependencies.ts";
import {
  type GateCheckpoint,
  type StepStatus,
  WAITING_FOR_APPROVAL,
  APPROVAL_WAIT_MS,
} from "../steps/gates.ts";
import { type StepLogInfo, summarizeBridgeResult, text } from "../steps/summaries.ts";
import { ApprovalDecided } from "../task-documents.ts";

export async function readBridgeResult({
  deps,
  full,
  api,
  context,
  startedAt,
  recordStep,
  isBuiltin,
  result,
  meta,
}: {
  deps: Deps;
  full: string;
  api: ToolExecutionApi<JsonValue, GateCheckpoint>;
  context: Context;
  startedAt: string;
  recordStep: (status: StepStatus, info?: StepLogInfo) => Promise<void>;
  isBuiltin: boolean;
  result: McpResult;
  meta: ConclaveMeta | undefined;
}) {
  if (meta?.status === "approval_required" && meta.approval_id) {
    await deps.parks.record(meta.approval_id, deps.workflowId, String(api.taskId));
    await api.details({ approval: { id: meta.approval_id, status: "pending" } }, context);
    await recordStep("waiting", { detail: WAITING_FOR_APPROVAL });
    return {
      kind: "sleep" as const,
      signals: [ApprovalDecided.key(meta.approval_id)],
      until: api.now() + APPROVAL_WAIT_MS,
      checkpoint: { startedAt, approvalId: meta.approval_id },
    };
  }
  const summary = summarizeBridgeResult(full, result.text, result.isError);
  await recordStep(summary.status, { detail: summary.detail, error: summary.error });
  let output: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = text(
    result.text,
  );
  if (isBuiltin && !result.isError && result.images?.length) {
    const agentState = await api.snapshot(AgentDoc, api.conversationId, context).catch(() => undefined);
    const activeModel = agentState?.model
      ? api.models.getModel(agentState.model.provider, agentState.model.modelId)
      : undefined;
    const supportsImage =
      !activeModel || !Array.isArray(activeModel.input) || activeModel.input.includes("image");
    if (supportsImage) {
      output = [...output, ...result.images];
    } else {
      output = text(
        `${result.text}\n[Visual slide images omitted because the active model does not accept image inputs; inspect the structured qa report above.]`,
      );
    }
  }
  return {
    output,
    isError: result.isError,
    details: {
      labels: meta?.label_ids ?? [],
      artifacts: meta?.artifact_ids ?? [],
      status: meta?.status ?? "ok",
    },
  };
}
