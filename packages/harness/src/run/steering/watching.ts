import type { AgentDefinition } from "@conclave/agent-defs";
import type { TaskRecord } from "../../core/records/tasks.ts";
import type { RunTimers } from "../state.ts";
import type { RunInput, RunDeps } from "../types.ts";
import { isTaskSteerable } from "./steerable.ts";
import type { SteerIn } from "./types.ts";

export async function watchSteers({
  input,
  task,
  deps,
  def,
  timers,
  applySteer,
}: {
  input: RunInput;
  task: TaskRecord;
  deps: RunDeps;
  def: AgentDefinition;
  timers: RunTimers;
  applySteer: (s: SteerIn) => Promise<void>;
}) {
  for (const s of input.steers ?? []) await applySteer(s);
  const steerable = isTaskSteerable({
    agent_role: def.role,
    purpose: task.purpose,
    result_schema: task.result_schema,
  });
  if (deps.steers && steerable) {
    timers.steerTimer = setInterval(() => {
      void deps
        .steers!.pendingSteers(input.rootTaskId)
        .then(async (list) => {
          for (const s of list) await applySteer(s);
        })
        .catch(() => undefined);
    }, 1500);
  }
}
