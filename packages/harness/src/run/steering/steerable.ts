import type { TaskRecord } from "../../core/records/tasks.ts";

export const NON_STEERABLE_ROLES = new Set(["extractor", "checker", "watcher"]);
export function isTaskSteerable(task: Pick<TaskRecord, "agent_role" | "purpose" | "result_schema">): boolean {
  if (NON_STEERABLE_ROLES.has(task.agent_role)) return false;
  const isWorkflow = task.purpose === "workflow" && !task.result_schema;
  const isBackground = Boolean(task.purpose && task.purpose !== "chat") || Boolean(task.result_schema);
  return !isBackground || isWorkflow;
}
