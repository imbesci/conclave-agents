import { trace } from "@opentelemetry/api";
import type { StepLogInfo } from "./summaries.ts";
import type { Deps } from "../dependencies.ts";
import type { TaskStep } from "../../state/types.ts";
import type { ConclaveTaskDoc } from "../task-documents.ts";
import type { GateCheckpoint, StepStatus } from "./gates.ts";

export const tracer = trace.getTracer("conclave-agents");
export function stepStart(api: { checkpoint: GateCheckpoint | undefined; now(): number }): string {
  return api.checkpoint?.startedAt ?? new Date(api.now()).toISOString();
}
export type StepShown = Pick<
  TaskStep,
  "stepId" | "tool" | "label" | "replaySafe" | "title" | "argsPreview" | "childTaskId" | "startedAt"
>;
export function reportStep(
  deps: Deps,
  task: Pick<ConclaveTaskDoc, "taskId" | "rootTaskId" | "role">,
  step: StepShown,
  status: StepStatus,
  info: StepLogInfo = {},
): { pushed: Promise<void> | undefined; saved: Promise<void> | undefined } {
  const argsPreview = info.argsPreview ?? step.argsPreview;
  const endedAt = status === "done" || status === "failed" ? new Date().toISOString() : undefined;
  const pushed = deps.core
    .pushStream?.(task.taskId, {
      kind: "activity",
      step_id: step.stepId,
      tool: step.tool,
      label: step.label,
      role: task.role,
      status,
      ...(step.title ? { title: step.title } : {}),
      ...(step.startedAt ? { started_at: step.startedAt } : {}),
      ...(endedAt ? { ended_at: endedAt } : {}),
      ...(step.childTaskId ? { child_task_id: step.childTaskId } : {}),
      ...(argsPreview ? { args_preview: argsPreview } : {}),
      ...(info.detail ? { detail: info.detail } : {}),
      ...(info.error ? { error: info.error } : {}),
    })
    ?.catch?.(() => undefined);
  const saved = deps.steps
    ?.upsertStep({
      stepId: step.stepId,
      rootTaskId: task.rootTaskId || task.taskId,
      taskId: task.taskId,
      role: task.role,
      tool: step.tool,
      label: step.label,
      replaySafe: step.replaySafe,
      status,
      ...(step.title ? { title: step.title } : {}),
      ...(step.startedAt ? { startedAt: step.startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
      ...(step.childTaskId ? { childTaskId: step.childTaskId } : {}),
      ...(argsPreview ? { argsPreview } : {}),
      ...(info.detail ? { detail: info.detail } : {}),
      ...(info.error ? { error: info.error } : {}),
    })
    .catch(() => undefined);
  return { pushed, saved };
}
export function makeStepRecorder(
  deps: Deps,
  task: Pick<ConclaveTaskDoc, "taskId" | "rootTaskId" | "role">,
  step: StepShown,
): (status: StepStatus, info?: StepLogInfo) => Promise<void> {
  let pgChain: Promise<void> = Promise.resolve();
  return (status: StepStatus, info: StepLogInfo = {}): Promise<void> => {
    const argsPreview = info.argsPreview ?? step.argsPreview;
    const endedAt = status === "done" || status === "failed" ? new Date().toISOString() : undefined;
    void deps.core
      .pushStream?.(task.taskId, {
        kind: "activity",
        step_id: step.stepId,
        tool: step.tool,
        label: step.label,
        role: task.role,
        status,
        ...(step.title ? { title: step.title } : {}),
        ...(step.startedAt ? { started_at: step.startedAt } : {}),
        ...(endedAt ? { ended_at: endedAt } : {}),
        ...(step.childTaskId ? { child_task_id: step.childTaskId } : {}),
        ...(argsPreview ? { args_preview: argsPreview } : {}),
        ...(info.detail ? { detail: info.detail } : {}),
        ...(info.error ? { error: info.error } : {}),
      })
      ?.catch?.(() => undefined);
    if (!deps.steps) return pgChain;
    const record: TaskStep = {
      stepId: step.stepId,
      rootTaskId: task.rootTaskId || task.taskId,
      taskId: task.taskId,
      role: task.role,
      tool: step.tool,
      label: step.label,
      replaySafe: step.replaySafe,
      status,
      ...(step.title ? { title: step.title } : {}),
      ...(step.startedAt ? { startedAt: step.startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
      ...(step.childTaskId ? { childTaskId: step.childTaskId } : {}),
      ...(argsPreview ? { argsPreview } : {}),
      ...(info.detail ? { detail: info.detail } : {}),
      ...(info.error ? { error: info.error } : {}),
    };
    pgChain = pgChain.then(() => deps.steps!.upsertStep(record)).catch(() => undefined);
    return pgChain;
  };
}
export function recordDelegateStep(
  deps: Deps,
  lead: ConclaveTaskDoc,
  call: { piTaskId: string; role: string } & Pick<
    StepShown,
    "title" | "childTaskId" | "argsPreview" | "startedAt"
  >,
  status: StepStatus,
  info: StepLogInfo = {},
): ReturnType<typeof reportStep> {
  const { piTaskId, role, ...shown } = call;
  const step = {
    ...shown,
    stepId: `${lead.rootTaskId || lead.taskId}:delegate:${piTaskId}`,
    tool: `delegate.${role}`,
    label: call.title || `Delegate to ${role}`,
    replaySafe: true,
  };
  return reportStep(deps, lead, step, status, info);
}
