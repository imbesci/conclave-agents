import type { RunOutcome } from "@conclave/harness";
import {
  workflowInfo,
  sleep,
  executeChild,
  ChildWorkflowCancellationType,
  CancellationScope,
  setHandler,
  patched,
  isCancellation,
  condition,
} from "@temporalio/workflow";
import { triggerPlaybookRun, finish, activate } from "./activities.ts";
import { approvalDecided, questionAnswered, steerTask, cancelTask, taskState } from "./signals.ts";
import type { TaskInput, TaskState, ScheduledPlaybookInput, Decision, Answered, Steer } from "./types.ts";

const MAX_SLEEP_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIVE_MS = 4 * 60 * 60 * 1000;
const PLAYBOOK_WAIT_MS = 3 * 60 * 60 * 1000;

export async function agentTask(input: TaskInput): Promise<TaskState> {
  return runTaskLoop(input);
}

export async function scheduledPlaybookTask(input: ScheduledPlaybookInput): Promise<TaskState> {
  const wf = workflowInfo();
  const { busyPauseMs = 60000, ...asked } = input;
  const ask = () =>
    triggerPlaybookRun({
      ...asked,
      idempotencyKey: `${wf.workflowId}:${wf.firstExecutionRunId}`,
    });
  let trigger = await ask();
  const giveUpAt = Date.now() + PLAYBOOK_WAIT_MS;
  for (
    let wait = busyPauseMs;
    trigger.skipped && trigger.busy && Date.now() + wait <= giveUpAt;
    wait = Math.min(wait * 2, 300000)
  ) {
    await sleep(wait);
    trigger = await ask();
  }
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

async function conclude(rootTaskId: string, outcome: RunOutcome): Promise<RunOutcome> {
  return CancellationScope.nonCancellable(async () => {
    try {
      await finish(rootTaskId, outcome);
      return outcome;
    } catch {
      if (outcome.kind === "cancelled") return outcome;
      const failed: RunOutcome =
        outcome.kind === "failed"
          ? outcome
          : { kind: "failed", reason: "the answer was ready but could not be saved" };
      await finish(rootTaskId, failed).catch(() => undefined);
      return failed;
    }
  });
}

async function endCancelled(rootTaskId: string, state: TaskState): Promise<TaskState> {
  state.phase = "delivering";
  await conclude(rootTaskId, { kind: "cancelled" });
  state.phase = "cancelled";
  return state;
}

async function endOverBudget(rootTaskId: string, state: TaskState): Promise<TaskState> {
  const reason = "task exceeded its cumulative runtime budget";
  state.phase = "delivering";
  await conclude(rootTaskId, { kind: "failed", reason });
  state.phase = "failed";
  state.outcome = reason;
  return state;
}

async function endWithOutcome(rootTaskId: string, state: TaskState, outcome: RunOutcome): Promise<TaskState> {
  state.phase = "delivering";
  const ended = await conclude(rootTaskId, outcome);
  state.phase = ended.kind === "asleep" ? "failed" : ended.kind;
  state.outcome = ended.kind === "failed" ? ended.reason : undefined;
  return state;
}

function budgetForActivation(input: TaskInput, remainingMs: number): number {
  return typeof input.budgetMs === "number" && input.budgetMs > 0
    ? Math.min(remainingMs, input.budgetMs)
    : remainingMs;
}

function noteSleep(state: TaskState, outcome: Extract<RunOutcome, { kind: "asleep" }>): void {
  state.phase = "asleep";
  state.pendingApprovals = outcome.pendingApprovals;
  state.pendingQuestions = outcome.pendingQuestions ?? 0;
  state.wakeAt = outcome.wakeAt;
}

async function runTaskLoop(input: TaskInput): Promise<TaskState> {
  const decisions: Decision[] = [];
  const answers: Answered[] = [];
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
  setHandler(questionAnswered, (a) => {
    answers.push(a);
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
      return endCancelled(input.rootTaskId, state);
    }
    const enforceBudget = patched("cumulative-active-budget-v1");
    const remainingMs = MAX_ACTIVE_MS - activeMsUsed;
    if (enforceBudget && remainingMs <= 0) {
      return endOverBudget(input.rootTaskId, state);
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
          ...(answers.length ? { answers: answers.splice(0) } : {}),
          steers: pendingSteers.splice(0),
          cancel,
          budgetMs: budgetForActivation(input, remainingMs),
          ...(input.modelId ? { modelId: input.modelId } : {}),
          ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
          ...(input.mode ? { mode: input.mode } : {}),
        }),
      );
    } catch (err) {
      if (isCancellation(err) || cancel) {
        outcome = { kind: "cancelled" };
      } else {
        outcome = { kind: "failed", reason: "it kept running into a technical problem" };
      }
    } finally {
      activeMsUsed += Math.max(0, Date.now() - startedAt);
      activeScope = undefined;
    }

    if (CancellationScope.current().consideredCancelled) cancel = true;
    if (cancel) {
      return endCancelled(input.rootTaskId, state);
    }
    if (outcome.kind === "asleep") {
      noteSleep(state, outcome);
      const timeout = outcome.wakeAt ? Math.max(0, outcome.wakeAt - Date.now()) : MAX_SLEEP_MS;
      try {
        await condition(
          () => decisions.length > 0 || answers.length > 0 || pendingSteers.length > 0 || cancel,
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
    return endWithOutcome(input.rootTaskId, state, outcome);
  }
}
