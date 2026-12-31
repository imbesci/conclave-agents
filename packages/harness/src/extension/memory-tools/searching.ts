import type { JsonValue } from "@earendil-works/chord/json";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str, opt, oneOf, int } from "@earendil-works/pi-schema";
import { withToolApprovalContext } from "../../core/tool-approval-context.ts";
import type { McpTool } from "../../mcp/types.ts";
import type { Deps } from "../dependencies.ts";
import { checkCoreToolGate } from "../gates/core-gate.ts";
import { handleCore409 } from "../gates/task-stopped.ts";
import type { GateCheckpoint } from "../steps/gates.ts";
import { stepStart, makeStepRecorder, reportStep } from "../steps/recording.ts";
import { lendingSlot } from "../steps/slots.ts";
import { text, clipLog } from "../steps/summaries.ts";
import { ConclaveTask } from "../task-documents.ts";
import { MEMORY_SEARCH } from "../tool-rules/names.ts";

export function createMemorySearchTool(deps: Deps) {
  const searchTool = defineTool<object, JsonValue, GateCheckpoint>({
    name: MEMORY_SEARCH,
    description:
      "Search all eligible memories (session, personal, shared, room, division — including labelled memories not pushed automatically) using hybrid semantic + keyword search.",
    parameters: obj({
      query: str({ description: "Natural-language search query, topic, or code" }),
      scope: opt(
        oneOf(["session", "personal", "shared", "space", "division"] as const, {
          description: "Optional scope filter",
        }),
      ),
      kind: opt(
        oneOf(["correction", "preference", "procedure", "decision", "fact", "reference"] as const, {
          description: "Optional memory kind filter",
        }),
      ),
      limit: opt(int({ description: "Max results to return (1-20, default 8)" })),
    }) as unknown as McpTool["inputSchema"],
    replay: "safe",
    execute: lendingSlot(deps, async (args, api, context) => {
      const task = await api.snapshot(ConclaveTask, api.conversationId, context);
      if (!task?.taskId) return { output: text("This conversation has no Conclave task."), isError: true };
      const a = args as { query?: string; scope?: string; kind?: string; limit?: number };
      const q = String(a.query ?? "").trim();
      const step = {
        stepId: `${task.rootTaskId || task.taskId}:${String(api.taskId)}`,
        tool: "memory.search",
        label: "Search memories",
        replaySafe: true,
        argsPreview: clipLog(q || "(all)", 140),
        startedAt: stepStart(api),
      };
      const searchPayload = {
        query: q,
        ...(a.scope ? { scope: a.scope } : {}),
        ...(a.kind ? { kind: a.kind } : {}),
        ...(typeof a.limit === "number" ? { limit: a.limit } : {}),
      };
      const recordStep = makeStepRecorder(deps, task, step);
      const gated = await checkCoreToolGate(
        deps,
        task,
        "memory.search",
        searchPayload,
        api,
        context,
        recordStep,
        step.startedAt,
      );
      if (!gated.proceed) return gated.result;
      await reportStep(deps, task, step, "running").saved;
      try {
        const res = await withToolApprovalContext(
          { approvalId: gated.approvalId, callId: String(api.taskId) },
          () => deps.core.searchTaskMemories(task.taskId, searchPayload),
        );
        await reportStep(deps, task, step, "done", { detail: `${res.memories.length} matches` }).saved;
        return { output: text(JSON.stringify(res)) };
      } catch (err) {
        const error = clipLog(err instanceof Error ? err.message : String(err), 600);
        await reportStep(deps, task, step, "failed", { error }).saved;
        return await handleCore409(deps, task.taskId, err);
      }
    }),
  });
  return searchTool;
}
