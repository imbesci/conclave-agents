import { type Client, WorkflowIdReusePolicy } from "@temporalio/client";
import { agentTask } from "../workflows/agent-task.ts";
import {
  type SessionTitleWorkflowInput,
  sessionTitle,
  type MemoryExtractWorkflowInput,
  extractMemory,
} from "../workflows/after-turn.ts";
import { approvalDecided, questionAnswered, steerTask, cancelTask, taskState } from "../workflows/signals.ts";
import {
  type TaskThinkingLevel,
  type TaskInput,
  type Decision,
  type Answered,
  type Steer,
  type TaskState,
} from "../workflows/types.ts";
import { workflowIdFor, TASK_QUEUE, sessionTitleWorkflowIdFor, memoryExtractWorkflowIdFor } from "./ids.ts";

export async function startTask(
  client: Client,
  rootTaskId: string,
  prompt: string,
  opts?: { modelId?: string; thinkingLevel?: TaskThinkingLevel; mode?: string; budgetMs?: number },
): Promise<string> {
  const workflowId = workflowIdFor(rootTaskId);
  const arg: TaskInput = {
    rootTaskId,
    prompt,
    ...(opts?.modelId ? { modelId: opts.modelId } : {}),
    ...(opts?.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
    ...(opts?.mode ? { mode: opts.mode } : {}),
    ...(typeof opts?.budgetMs === "number" && opts.budgetMs > 0 ? { budgetMs: opts.budgetMs } : {}),
  };
  await client.workflow.start(agentTask, {
    taskQueue: TASK_QUEUE,
    workflowId,
    args: [arg],
    workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
  });
  return workflowId;
}

export async function startSessionTitle(client: Client, input: SessionTitleWorkflowInput): Promise<string> {
  const workflowId = sessionTitleWorkflowIdFor(input.rootTaskId);
  await client.workflow.start(sessionTitle, {
    taskQueue: TASK_QUEUE,
    workflowId,
    args: [input],
    workflowExecutionTimeout: "90 seconds",
    workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
  });
  return workflowId;
}

export async function startMemoryExtract(
  client: Client,
  input: MemoryExtractWorkflowInput,
  suffix = "turn",
): Promise<string> {
  const workflowId = memoryExtractWorkflowIdFor(input.rootTaskId, suffix);
  await client.workflow.start(extractMemory, {
    taskQueue: TASK_QUEUE,
    workflowId,
    args: [input],
    workflowExecutionTimeout: "90 seconds",
    workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
  });
  return workflowId;
}

export async function decide(client: Client, workflowId: string, decision: Decision): Promise<void> {
  await client.workflow.getHandle(workflowId).signal(approvalDecided, decision);
}

export async function answered(client: Client, workflowId: string, answer: Answered): Promise<void> {
  await client.workflow.getHandle(workflowId).signal(questionAnswered, answer);
}

export async function steer(client: Client, rootTaskId: string, s: Steer): Promise<void> {
  await client.workflow.getHandle(workflowIdFor(rootTaskId)).signal(steerTask, s);
}

export async function cancel(client: Client, rootTaskId: string): Promise<void> {
  await client.workflow.getHandle(workflowIdFor(rootTaskId)).signal(cancelTask);
}

export async function openRuns(client: Client): Promise<string[]> {
  const prefix = workflowIdFor("");
  const ids: string[] = [];
  for await (const wf of client.workflow.list({
    query: `WorkflowType = "agentTask" AND ExecutionStatus = "Running"`,
  })) {
    if (wf.workflowId.startsWith(prefix)) ids.push(wf.workflowId.slice(prefix.length));
  }
  return ids;
}

export async function runIsOpen(client: Client, rootTaskId: string): Promise<boolean> {
  return (await client.workflow.getHandle(workflowIdFor(rootTaskId)).describe()).status.name === "RUNNING";
}

export async function terminate(client: Client, rootTaskId: string): Promise<void> {
  await client.workflow
    .getHandle(workflowIdFor(rootTaskId))
    .terminate("the run was stopped and did not end by itself");
}

export async function state(client: Client, rootTaskId: string): Promise<TaskState> {
  return client.workflow.getHandle(workflowIdFor(rootTaskId)).query(taskState);
}
