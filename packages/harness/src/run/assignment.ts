import { agent } from "@conclave/agent-defs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskRecord } from "../core/records/tasks.ts";
import type { Assignment, TaskKind } from "./state.ts";
import type { RunDeps, RunInput } from "./types.ts";

export function taskKind(task: TaskRecord): TaskKind {
  const isWorkflow = task.purpose === "workflow" && !task.result_schema;
  const hasOwnPurpose = Boolean(task.purpose && task.purpose !== "chat");
  return {
    isWorkflow,
    isBackground: hasOwnPurpose || Boolean(task.result_schema),
    resultSchema: hasOwnPurpose && !isWorkflow ? (task.result_schema ?? undefined) : undefined,
  };
}

export function createAssignment(
  input: RunInput,
  task: TaskRecord,
  kind: TaskKind,
  deps: RunDeps,
): Assignment {
  return {
    ...kind,
    input,
    context: BACKGROUND_CONTEXT,
    task,
    deps,
    def: agent(task.agent_role),
    noticed: { sawInit409: false, sawTaskStopped: false, calculatorsFailed: false },
  };
}

export function mayAskPeople({ task, def, isBackground, isWorkflow }: Assignment): boolean {
  return task.can_ask === true && def.role === "lead" && !task.parent_task_id && !isBackground && !isWorkflow;
}

export function tokenBudgetOf(task: TaskRecord): number | null {
  const budget = task.token_budget;
  return typeof budget === "number" && Number.isFinite(budget) && budget > 0 ? budget : null;
}
