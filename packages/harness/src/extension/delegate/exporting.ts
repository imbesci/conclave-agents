import { toolMatches } from "@conclave/agent-defs";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import { missingDeliverables, exportedNames, findFile } from "../../delegation/deliverables.ts";
import type { Deps } from "../dependencies.ts";
import type { GatedExecute } from "../steps/gates.ts";
import { stepLabel } from "../steps/labels.ts";
import { type StepShown, reportStep } from "../steps/recording.ts";
import { clipLog } from "../steps/summaries.ts";
import { type ConclaveTaskDoc, ConclaveSeen, addSeen } from "../task-documents.ts";
import type { DelegateCheckpoint, DelegateChild } from "./types.ts";

export async function exportForSubagent(
  deps: Deps,
  child: ConclaveTaskDoc,
  conversationId: ConversationId,
  api: ToolExecutionApi<JsonValue, DelegateCheckpoint>,
  context: Parameters<GatedExecute>[2],
): Promise<string[]> {
  const missing = missingDeliverables(
    child.deliverables,
    (await api.snapshot(ConclaveSeen, conversationId, context))?.files,
  );
  const scope = (await api.memo<DelegateChild>("conclave.delegate.child", context))?.scope ?? [];
  const may = (tool: string) =>
    scope.some((p) => toolMatches(p, tool)) && !deps.disabledToolPatterns?.some((p) => toolMatches(p, tool));
  if (!missing.length || !may("sandbox.list_files") || !may("sandbox.export")) return [];
  const call = async (tool: "list_files" | "export", args: Record<string, unknown>) => {
    const token = await deps.core.mint(child.taskId, `sandbox.${tool}`);
    const result = await deps.bridge.call(
      "sandbox",
      tool,
      args,
      token,
      undefined,
      deps.dynamicServers?.get("sandbox"),
    );
    const meta = result.conclave;
    if (meta) {
      const files = exportedNames(result.text, meta.artifact_ids);
      await api.commit(
        (tx) =>
          addSeen(tx, conversationId, { labelIds: meta.label_ids, artifacts: meta.artifact_ids, files }),
        context,
      );
    }
    return result;
  };
  let listing: string;
  try {
    const listed = await call("list_files", {});
    if (listed.isError) return [];
    listing = listed.text;
  } catch (err) {
    if (context.abortSignal?.aborted) throw err;
    return [];
  }
  const notes: string[] = [];
  for (const name of missing) {
    const path = findFile(listing, name);
    if (!path) continue;
    const step: StepShown = {
      stepId: `${child.rootTaskId}:${child.delegateTaskId}:export:${name}`,
      tool: "sandbox.export",
      label: stepLabel("sandbox.export"),
      replaySafe: false,
      argsPreview: `path=${path}`,
      startedAt: new Date(api.now()).toISOString(),
    };
    let failure: string | undefined;
    try {
      const result = await call("export", { path, name });
      if (result.conclave?.status === "approval_required")
        failure = "it needs an approval, which only a call of its own can wait for";
      else if (result.isError) failure = clipLog(result.text, 200);
    } catch (err) {
      if (context.abortSignal?.aborted) throw err;
      failure = clipLog(err instanceof Error ? err.message : String(err), 200);
    }
    const shown = reportStep(
      deps,
      child,
      step,
      failure ? "failed" : "done",
      failure ? { error: failure } : {},
    );
    await shown.pushed;
    await shown.saved;
    notes.push(
      failure
        ? `${name} is saved in its sandbox but could not be exported: ${failure}`
        : `${name} was saved but not exported, so it was exported automatically; check that it is finished`,
    );
  }
  return notes;
}
