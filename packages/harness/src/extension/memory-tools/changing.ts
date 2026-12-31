import type { JsonValue } from "@earendil-works/chord/json";
import { type ToolRegistration, defineTool } from "@earendil-works/pi-durable";
import { obj, str, opt, arr } from "@earendil-works/pi-schema";
import type { McpTool } from "../../mcp/types.ts";
import type { Deps } from "../dependencies.ts";
import { handleCore409 } from "../gates/task-stopped.ts";
import type { GateCheckpoint } from "../steps/gates.ts";
import { stepStart, reportStep } from "../steps/recording.ts";
import { lendingSlot } from "../steps/slots.ts";
import { text, clipLog } from "../steps/summaries.ts";
import { ConclaveTask } from "../task-documents.ts";
import { MEMORY_UPDATE, MEMORY_REQUEST_REMOVAL } from "../tool-rules/names.ts";

function createUpdateTool(deps: Deps) {
  const updateTool = defineTool<object, JsonValue, GateCheckpoint>({
    name: MEMORY_UPDATE,
    description:
      "Update an existing session or personal memory owned by the requester. Updating an active directive requires a fresh verbatim `quote` from the user.",
    parameters: obj({
      memory_id: str({ description: "The memory_id to update" }),
      body: str({ description: "Updated memory content" }),
      title: opt(str({ description: "Optional updated title" })),
      keywords: opt(arr(str(), { description: "Optional updated search keywords" })),
      quote: opt(str({ description: "Exact verbatim quote from the user authorizing the update" })),
      rationale: opt(str({ description: "Short reason for updating" })),
    }) as unknown as McpTool["inputSchema"],
    replay: "unsafe",
    execute: lendingSlot(deps, async (args, api, context) => {
      const task = await api.snapshot(ConclaveTask, api.conversationId, context);
      if (!task?.taskId) return { output: text("This conversation has no Conclave task."), isError: true };
      const a = args as {
        memory_id: string;
        body: string;
        title?: string;
        keywords?: string[];
        quote?: string;
        rationale?: string;
      };
      const memoryId = String(a.memory_id ?? "").trim();
      const step = {
        stepId: `${task.rootTaskId || task.taskId}:${String(api.taskId)}`,
        tool: "memory.update",
        label: "Update memory",
        replaySafe: false,
        argsPreview: clipLog(`memory=${memoryId}`, 120),
        startedAt: stepStart(api),
      };
      await reportStep(deps, task, step, "running").saved;
      try {
        const res = await deps.core.updateTaskMemory(task.taskId, memoryId, {
          call_id: `${task.taskId}:${String(api.taskId)}`,
          body: a.body,
          ...(a.title ? { title: a.title } : {}),
          ...(a.keywords?.length ? { keywords: a.keywords } : {}),
          ...(a.quote ? { quote: a.quote } : {}),
          ...(a.rationale ? { rationale: a.rationale } : {}),
        });
        await reportStep(deps, task, step, "done").saved;
        return { output: text(JSON.stringify(res)) };
      } catch (err) {
        const error = clipLog(err instanceof Error ? err.message : String(err), 600);
        await reportStep(deps, task, step, "failed", { error }).saved;
        return await handleCore409(deps, task.taskId, err);
      }
    }),
  });
  return updateTool;
}

export function createMemoryChangeTools(
  deps: Deps,
  readTool: ToolRegistration<object, JsonValue, GateCheckpoint>,
  searchTool: ToolRegistration<object, JsonValue, GateCheckpoint>,
  rememberTool: ToolRegistration<object, JsonValue, GateCheckpoint>,
): Array<{ full: string; tool: ToolRegistration }> {
  const updateTool = createUpdateTool(deps);

  const removeReqTool = defineTool<object, JsonValue, GateCheckpoint>({
    name: MEMORY_REQUEST_REMOVAL,
    description:
      "Request removal of an outdated, wrong, or user-cancelled memory. Always use this tool when the user asks to remove, delete, drop, or forget an existing rule or memory — never use memory__remember or memory__update to remove it. Unconfirmed candidates are removed immediately; active memories stay in effect and queue a non-blocking approval card in the user's Inbox (max 3 per run).",
    parameters: obj({
      memory_id: str({ description: "The memory_id to remove or propose removing" }),
      rationale: str({ description: "Clear explanation of why this memory should be removed" }),
    }) as unknown as McpTool["inputSchema"],
    replay: "unsafe",
    execute: lendingSlot(deps, async (args, api, context) => {
      const task = await api.snapshot(ConclaveTask, api.conversationId, context);
      if (!task?.taskId) return { output: text("This conversation has no Conclave task."), isError: true };
      const a = args as { memory_id: string; rationale: string };
      const memoryId = String(a.memory_id ?? "").trim();
      const step = {
        stepId: `${task.rootTaskId || task.taskId}:${String(api.taskId)}`,
        tool: "memory.request_removal",
        label: "Request memory removal",
        replaySafe: false,
        argsPreview: clipLog(`memory=${memoryId}`, 120),
        startedAt: stepStart(api),
      };
      await reportStep(deps, task, step, "running").saved;
      try {
        const res = await deps.core.requestMemoryRemoval(task.taskId, memoryId, {
          call_id: `${task.taskId}:${String(api.taskId)}`,
          rationale: a.rationale ?? "",
        });
        await reportStep(deps, task, step, "done", {
          detail: res.removed_directly ? "candidate removed" : "sent to inbox",
        }).saved;
        return { output: text(JSON.stringify(res)) };
      } catch (err) {
        const error = clipLog(err instanceof Error ? err.message : String(err), 600);
        await reportStep(deps, task, step, "failed", { error }).saved;
        return await handleCore409(deps, task.taskId, err);
      }
    }),
  });

  return [
    { full: "memory.read", tool: readTool },
    { full: "memory.search", tool: searchTool },
    { full: "memory.remember", tool: rememberTool },
    { full: "memory.update", tool: updateTool },
    { full: "memory.request_removal", tool: removeReqTool },
  ];
}
