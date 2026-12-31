import type { JsonValue } from "@earendil-works/chord/json";
import { type ToolRegistration, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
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
import { MEMORY_READ } from "../tool-rules/names.ts";
import { createMemoryChangeTools } from "./changing.ts";
import { createMemoryRememberTool } from "./remembering.ts";
import { createMemorySearchTool } from "./searching.ts";

export function memoryTools(deps: Deps): Array<{ full: string; tool: ToolRegistration }> {
  const readTool = defineTool<object, JsonValue, GateCheckpoint>({
    name: MEMORY_READ,
    description:
      "Read the complete, unclipped text of an eligible memory (session, personal, shared, room note, or division standard) by memory_id.",
    parameters: obj({
      memory_id: str({ description: "The memory_id to read" }),
    }) as unknown as McpTool["inputSchema"],
    replay: "safe",
    execute: lendingSlot(deps, async (args, api, context) => {
      const task = await api.snapshot(ConclaveTask, api.conversationId, context);
      if (!task?.taskId) return { output: text("This conversation has no Conclave task."), isError: true };
      const memoryId = String((args as { memory_id?: unknown }).memory_id ?? "").trim();
      const step = {
        stepId: `${task.rootTaskId || task.taskId}:${String(api.taskId)}`,
        tool: "memory.read",
        label: "Read memory",
        replaySafe: true,
        argsPreview: clipLog(`memory=${memoryId}`, 120),
        startedAt: stepStart(api),
      };
      const recordStep = makeStepRecorder(deps, task, step);
      const gated = await checkCoreToolGate(
        deps,
        task,
        "memory.read",
        { memory_id: memoryId },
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
          () => deps.core.readTaskMemory(task.taskId, memoryId),
        );
        await reportStep(deps, task, step, "done").saved;
        return { output: text(JSON.stringify(res)) };
      } catch (err) {
        const error = clipLog(err instanceof Error ? err.message : String(err), 600);
        await reportStep(deps, task, step, "failed", { error }).saved;
        return await handleCore409(deps, task.taskId, err);
      }
    }),
  });

  const searchTool = createMemorySearchTool(deps);

  const rememberTool = createMemoryRememberTool(deps);

  return createMemoryChangeTools(deps, readTool, searchTool, rememberTool);
}
