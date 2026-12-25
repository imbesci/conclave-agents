/**
 * One workflow per Conclave root task. Temporal is the supervisor and the alarm clock; Pi Durable is the agent's own
 * durable state.
 *
 * - A `cancelTask` signal cancels the running `activate` activity immediately via a Temporal CancellationScope, so
 *   stopping an active run aborts the harness in seconds and never delivers its output.
 * - A `steerTask` signal wakes a sleeping workflow (and is also drained live during an active run).
 * - All workflow payloads are encrypted at rest/in transit by the Temporal PayloadCodec.
 */
import {
  ActivityCancellationType,
  CancellationScope,
  ChildWorkflowCancellationType,
  condition,
  defineQuery,
  defineSignal,
  executeChild,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";

import type { RunOutcome } from "@conclave/harness";

import type * as activities from "./activities.ts";

export type TaskThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type TaskInput = {
  rootTaskId: string;
  prompt: string;
  modelId?: string;
  thinkingLevel?: TaskThinkingLevel;
  /** What the person asked the agent to focus on: sandbox, research or audit. */
  mode?: string;
};
export type ScheduledPlaybookInput = {
  playbookId: string;
  triggerKind?: "scheduled" | "manual";
  triggeredBy?: string;
  spaceId?: string;
  input?: string;
};
export type Decision = { approvalId: string; piTaskId: string; status: string };
export type Steer = {
  steerId: string;
  author: string;
  text: string;
  mode?: "steer" | "follow_up";
};
export type TaskState = {
  phase: "running" | "asleep" | "delivering" | "done" | "failed" | "cancelled";
  activations: number;
  pendingApprovals: number;
  wakeAt?: number;
  outcome?: string;
  steers: Steer[];
};

export const approvalDecided = defineSignal<[Decision]>("approvalDecided");
export const steerTask = defineSignal<[Steer]>("steerTask");
export const cancelTask = defineSignal("cancelTask");
export const taskState = defineQuery<TaskState>("taskState");

const { activate } = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 hours",
  heartbeatTimeout: "40 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: {
    initialInterval: "5 seconds",
    backoffCoefficient: 2,
    maximumInterval: "2 minutes",
    maximumAttempts: 50,
  },
});

const { finish, triggerPlaybookRun } = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  retry: { initialInterval: "2 seconds", maximumAttempts: 20 },
});

/** The longest the workflow sleeps without checking in, even when Pi reports no deadline. */
const MAX_SLEEP_MS = 24 * 60 * 60 * 1000;
/** Cumulative active runtime safety ceiling across wakes (actual task cap comes from platform_config.max_task_runtime_seconds). */
const MAX_ACTIVE_MS = 4 * 60 * 60 * 1000;

export async function agentTask(input: TaskInput): Promise<TaskState> {
  return runTaskLoop(input);
}

/** Workflow fired by Temporal Schedules for recurring desk briefs.
 *
 * Calls core `/v1/playbooks/{id}/trigger` idempotently (keyed by workflowId so retries never spawn duplicate tasks),
 * then executes `agentTask` as a child workflow under `conclave-task-${task_id}` so live status queries, steering,
 * and cancellation work identically to human-initiated tasks (H1, C2).
 */
export async function scheduledPlaybookTask(
  input: ScheduledPlaybookInput,
): Promise<TaskState> {
  const wf = workflowInfo();
  const trigger = await triggerPlaybookRun({
    ...input,
    // Combine workflowId + firstExecutionRunId so workflow-level retries and activity retries stay idempotent
    // while two distinct manual triggers firing within the same UTC second never collide (L9).
    idempotencyKey: `${wf.workflowId}:${wf.firstExecutionRunId}`,
  });
  if (trigger.skipped) {
    return {
      phase: "done",
      activations: 0,
      pendingApprovals: 0,
      outcome: `skipped: ${trigger.reason}`,
      steers: [],
    };
  }
  return executeChild(agentTask, {
    workflowId: `conclave-task-${trigger.task_id}`,
    taskQueue: wf.taskQueue,
    args: [{ rootTaskId: trigger.task_id, prompt: trigger.prompt }],
    cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
    workflowIdReusePolicy: "REJECT_DUPLICATE",
  });
}

/**
 * Hand the outcome to core and return how the run really ended. If the answer can't be stored, the task is ended as
 * failed instead, so it never stays "running" and holds a place in the room's limit. If core can't be reached for that
 * either, core's own clean-up of lost runs ends the task later. Stopping the workflow doesn't cut this short.
 */
async function conclude(rootTaskId: string, outcome: RunOutcome): Promise<RunOutcome> {
  return CancellationScope.nonCancellable(async () => {
    try {
      await finish(rootTaskId, outcome);
      return outcome;
    } catch {
      if (outcome.kind === "cancelled") return outcome;
      const failed: RunOutcome =
        outcome.kind === "failed" ? outcome : { kind: "failed", reason: "the answer was ready but could not be saved" };
      await finish(rootTaskId, failed).catch(() => undefined);
      return failed;
    }
  });
}

async function runTaskLoop(input: TaskInput): Promise<TaskState> {
  const decisions: Decision[] = [];
  const pendingSteers: Steer[] = [];
  let cancel = false;
  let activeScope: CancellationScope | undefined;
  let activeMsUsed = 0;
  const state: TaskState = {
    phase: "running",
    activations: 0,
    pendingApprovals: 0,
    steers: [],
  };

  setHandler(approvalDecided, (d) => {
    decisions.push(d);
  });
  setHandler(steerTask, (s) => {
    pendingSteers.push(s);
    state.steers.push(s);
  });
  setHandler(cancelTask, () => {
    cancel = true;
    activeScope?.cancel();
  });
  setHandler(taskState, () => state);

  for (;;) {
    if (cancel) {
      state.phase = "delivering";
      await conclude(input.rootTaskId, { kind: "cancelled" });
      state.phase = "cancelled";
      return state;
    }
    const enforceBudget = patched("cumulative-active-budget-v1");
    const remainingMs = MAX_ACTIVE_MS - activeMsUsed;
    if (enforceBudget && remainingMs <= 0) {
      state.phase = "delivering";
      await conclude(input.rootTaskId, {
        kind: "failed",
        reason: "task exceeded its cumulative runtime budget",
      });
      state.phase = "failed";
      state.outcome = "task exceeded its cumulative runtime budget";
      return state;
    }
    state.phase = "running";
    state.activations++;
    const startedAt = Date.now();
    let outcome: Awaited<ReturnType<typeof activate>>;
    try {
      const scope = new CancellationScope();
      activeScope = scope;
      outcome = await scope.run(() =>
        activate({
          rootTaskId: input.rootTaskId,
          prompt: input.prompt,
          workflowId: workflowInfo().workflowId,
          decisions: decisions.splice(0),
          steers: pendingSteers.splice(0),
          cancel,
          budgetMs: remainingMs,
          ...(input.modelId ? { modelId: input.modelId } : {}),
          ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
          ...(input.mode ? { mode: input.mode } : {}),
        }),
      );
    } catch (err) {
      if (isCancellation(err) || cancel) {
        outcome = { kind: "cancelled" };
      } else {
        // Ensure task & playbook_run are never left stuck in 'running' after activity retry exhaustion (M4).
        // The error itself is in the workflow's history; "Activity task failed" helps nobody in the room.
        outcome = { kind: "failed", reason: "it kept running into a technical problem" };
      }
    } finally {
      activeMsUsed += Math.max(0, Date.now() - startedAt);
      activeScope = undefined;
    }

    // Cancelled from Temporal itself rather than by our signal: an answer that arrived in the same moment isn't sent.
    if (CancellationScope.current().consideredCancelled) cancel = true;
    if (cancel) {
      state.phase = "delivering";
      await conclude(input.rootTaskId, { kind: "cancelled" });
      state.phase = "cancelled";
      return state;
    }
    if (outcome.kind === "asleep") {
      state.phase = "asleep";
      state.pendingApprovals = outcome.pendingApprovals;
      state.wakeAt = outcome.wakeAt;
      const timeout = outcome.wakeAt
        ? Math.max(0, outcome.wakeAt - Date.now())
        : MAX_SLEEP_MS;
      try {
        await condition(
          () => decisions.length > 0 || pendingSteers.length > 0 || cancel,
          timeout,
        );
      } catch (err) {
        if (isCancellation(err)) {
          cancel = true;
        } else {
          throw err;
        }
      }
      continue;
    }
    state.phase = "delivering";
    const ended = await conclude(input.rootTaskId, outcome);
    state.phase = ended.kind === "asleep" ? "failed" : ended.kind;
    state.outcome = ended.kind === "failed" ? ended.reason : undefined;
    return state;
  }
}
