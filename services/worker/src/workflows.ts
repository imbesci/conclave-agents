import {
  ActivityCancellationType,
  CancellationScope,
  ChildWorkflowCancellationType,
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  executeChild,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  workflowInfo,
} from "@temporalio/workflow";

import type { MemoryExtractOutcome, RunOutcome, SessionTitleOutcome } from "@conclave/harness";

import type * as activities from "./activities.ts";

export type TaskThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type TaskInput = {
  rootTaskId: string;
  prompt: string;
  modelId?: string;
  thinkingLevel?: TaskThinkingLevel;
  mode?: string;
  budgetMs?: number;
};
export type ScheduledPlaybookInput = {
  playbookId: string;
  triggerKind?: "scheduled" | "manual";
  triggeredBy?: string;
  spaceId?: string;
  input?: string;
  busyPauseMs?: number;
};
export type Decision = { approvalId: string; piTaskId: string; status: string };
export type Answered = { questionId: string; piTaskId: string };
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
  pendingQuestions?: number;
  wakeAt?: number;
  outcome?: string;
  steers: Steer[];
};

export const approvalDecided = defineSignal<[Decision]>("approvalDecided");
export const questionAnswered = defineSignal<[Answered]>("questionAnswered");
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

const { finish } = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  scheduleToCloseTimeout: "24 hours",
  retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumInterval: "2 minutes" },
});

const { triggerPlaybookRun, notifyFeatureStage, notifyCalculatorPromotionStage, notifyMemoryChangeStage } =
  proxyActivities<typeof activities>({
    startToCloseTimeout: "2 minutes",
    retry: { initialInterval: "2 seconds", maximumAttempts: 20 },
  });

const {
  getFeatureRequest,
  applyFeatureRequest,
  revertFeatureRequest,
  expireFeatureRequest,
  getCalculatorPromotion,
  applyCalculatorPromotion,
  expireCalculatorPromotion,
  getMemoryChangeRequest,
  applyMemoryChangeRequest,
  expireMemoryChangeRequest,
  tendJob,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumInterval: "5 minutes" },
});

const { titleSession, extractTurnMemory } = proxyActivities<typeof activities>({
  scheduleToCloseTimeout: "60 seconds",
  startToCloseTimeout: "30 seconds",
  retry: { maximumAttempts: 1 },
});

export type SessionTitleWorkflowInput = {
  rootTaskId: string;
  prompt: string;
  modelId?: string;
};

export type MemoryExtractWorkflowInput = {
  rootTaskId: string;
  userText: string;
  steerId?: string;
  sourceMessageId?: string;
  steers?: { steerId?: string; messageId?: string; text: string }[];
  extractKey?: string;
  modelId?: string;
};

export async function sessionTitle(input: SessionTitleWorkflowInput): Promise<SessionTitleOutcome> {
  return titleSession(input);
}

export async function extractMemory(input: MemoryExtractWorkflowInput): Promise<MemoryExtractOutcome> {
  return extractTurnMemory(input);
}

const MAX_SLEEP_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIVE_MS = 4 * 60 * 60 * 1000;

const PLAYBOOK_WAIT_MS = 3 * 60 * 60 * 1000;

export async function agentTask(input: TaskInput): Promise<TaskState> {
  return runTaskLoop(input);
}

export async function scheduledPlaybookTask(input: ScheduledPlaybookInput): Promise<TaskState> {
  const wf = workflowInfo();
  const { busyPauseMs = 60_000, ...asked } = input;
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
    wait = Math.min(wait * 2, 300_000)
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
          ...(answers.length ? { answers: answers.splice(0) } : {}),
          steers: pendingSteers.splice(0),
          cancel,
          budgetMs:
            typeof input.budgetMs === "number" && input.budgetMs > 0
              ? Math.min(remainingMs, input.budgetMs)
              : remainingMs,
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
      state.phase = "delivering";
      await conclude(input.rootTaskId, { kind: "cancelled" });
      state.phase = "cancelled";
      return state;
    }
    if (outcome.kind === "asleep") {
      state.phase = "asleep";
      state.pendingApprovals = outcome.pendingApprovals;
      state.pendingQuestions = outcome.pendingQuestions ?? 0;
      state.wakeAt = outcome.wakeAt;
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
    state.phase = "delivering";
    const ended = await conclude(input.rootTaskId, outcome);
    state.phase = ended.kind === "asleep" ? "failed" : ended.kind;
    state.outcome = ended.kind === "failed" ? ended.reason : undefined;
    return state;
  }
}

export type JobInput = { kind: string; id: string };

const LOOKS_PER_RUN = 500;

export async function superviseJob(input: JobInput): Promise<void> {
  for (let i = 0; i < LOOKS_PER_RUN; i++) {
    const { again_in } = await tendJob(input.kind, input.id);
    if (again_in === null) return;
    await sleep(again_in * 1000);
  }
  await continueAsNew<typeof superviseJob>(input);
}

type StagedApprovalBaseState = {
  requestId: string;
  phase:
    | "pending"
    | "scheduled"
    | "applied"
    | "waiting_revert"
    | "reverted"
    | "declined"
    | "expired"
    | "cancelled";
  currentStage: number;
  remindersSent: number;
};

type StagedRecord = {
  status: string;
  current_stage?: number;
  created_at?: string | null;
  scheduled_for?: string | null;
  expires_at?: string | null;
  reverted_at?: string | null;
  reminder_hours?: number;
  ttl_hours?: number;
  approval_policy?: { reminder_hours?: number; ttl_hours?: number };
};

function ignoreUnlessCancelled(err: unknown): void {
  if (isCancellation(err)) throw err;
}

async function runStagedApproval<T extends StagedRecord>(opts: {
  requestId: string;
  reminderMs?: number;
  ttlMs?: number;
  decisionSignal: ReturnType<typeof defineSignal<[{ decidedBy?: string }]>>;
  cancelSignal: ReturnType<typeof defineSignal>;
  stateQuery: ReturnType<typeof defineQuery<any>>;
  fetch: (id: string) => Promise<T>;
  notify: (id: string, reminder: boolean) => Promise<unknown>;
  apply: (id: string) => Promise<T>;
  expire: (id: string) => Promise<unknown>;
  revert?: (id: string) => Promise<unknown>;
  reverifyCancel?: boolean;
}): Promise<StagedApprovalBaseState> {
  let decisionSeq = 0;
  let cancelled = false;
  const st: StagedApprovalBaseState = {
    requestId: opts.requestId,
    phase: "pending",
    currentStage: 0,
    remindersSent: 0,
  };
  setHandler(opts.decisionSignal, () => {
    decisionSeq += 1;
  });
  setHandler(opts.cancelSignal, () => {
    cancelled = true;
  });
  setHandler(opts.stateQuery, () => st);

  const countEarly = patched("approval-decision-while-telling-v1");
  let seenSeq = decisionSeq;
  let req = await opts.fetch(opts.requestId);
  st.currentStage = req.current_stage ?? 0;

  const reminderHours = req.reminder_hours ?? req.approval_policy?.reminder_hours ?? 24;
  const ttlHours = req.ttl_hours ?? req.approval_policy?.ttl_hours ?? 168;
  const reminderMs = opts.reminderMs ?? Math.max(1, reminderHours) * 60 * 60 * 1000;
  const ttlMs = opts.ttlMs ?? Math.max(1, ttlHours) * 60 * 60 * 1000;
  const parsedCreated = opts.ttlMs === undefined && req.created_at ? Date.parse(req.created_at) : Number.NaN;
  const deadline = Number.isFinite(parsedCreated) ? parsedCreated + ttlMs : Date.now() + ttlMs;
  let nextReminderAt = Date.now() + reminderMs;

  const tell = (reminder: boolean) => opts.notify(opts.requestId, reminder).catch(ignoreUnlessCancelled);

  let lastStageNotified = -1;
  while (req.status === "pending") {
    if (cancelled) {
      if (!opts.reverifyCancel) {
        st.phase = "cancelled";
        return st;
      }
      req = await opts.fetch(opts.requestId);
      if (req.status !== "pending") break;
      cancelled = false;
    }
    st.phase = "pending";
    st.currentStage = req.current_stage ?? 0;

    if (lastStageNotified !== st.currentStage) {
      await tell(false);
      lastStageNotified = st.currentStage;
      nextReminderAt = Date.now() + reminderMs;
    }

    const now = Date.now();
    const remaining = deadline - now;
    if (remaining <= 0) {
      await opts.expire(opts.requestId);
      st.phase = "expired";
      return st;
    }

    const waitMs = Math.min(Math.max(1, nextReminderAt - now), remaining);
    if (!countEarly) seenSeq = decisionSeq;
    const woke = await condition(() => decisionSeq > seenSeq || cancelled, waitMs);

    if (cancelled && !opts.reverifyCancel) {
      st.phase = "cancelled";
      return st;
    }

    seenSeq = decisionSeq;
    req = await opts.fetch(opts.requestId);
    if (req.status === "pending") {
      if (cancelled) cancelled = false;
      if (!woke && Date.now() >= nextReminderAt && Date.now() < deadline) {
        await tell(true);
        st.remindersSent += 1;
        nextReminderAt = Date.now() + reminderMs;
      }
      continue;
    }
    break;
  }

  if (req.status === "declined" || req.status === "expired" || req.status === "cancelled") {
    st.phase = req.status;
    return st;
  }
  if (cancelled && !opts.reverifyCancel) {
    st.phase = "cancelled";
    return st;
  }

  if (req.status === "scheduled" || (req.status === "approved" && req.scheduled_for)) {
    let wakes: boolean | undefined;
    for (;;) {
      const delay = (req.scheduled_for ? Date.parse(req.scheduled_for) : 0) - Date.now();
      if (delay <= 0) break;
      st.phase = "scheduled";
      wakes ??= patched("scheduled-change-wakes-v1");
      await condition(() => cancelled || (wakes === true && decisionSeq > seenSeq), delay);
      if (cancelled) {
        st.phase = "cancelled";
        return st;
      }
      seenSeq = decisionSeq;
      req = await opts.fetch(opts.requestId);
      if (req.status === "cancelled") {
        st.phase = "cancelled";
        return st;
      }
      if (!wakes || req.status === "applied") break;
    }
  }

  if (req.status !== "applied") {
    req = await opts.apply(opts.requestId);
  }
  if (req.status === "cancelled") {
    st.phase = "cancelled";
    return st;
  }
  st.phase = "applied";

  if (opts.revert && req.expires_at && !req.reverted_at) {
    const ttlLeft = Date.parse(req.expires_at) - Date.now();
    if (ttlLeft > 0) {
      st.phase = "waiting_revert";
      await sleep(ttlLeft);
    }
    await opts.revert(opts.requestId);
    st.phase = "reverted";
  }

  return st;
}

export type FeatureApprovalInput = {
  requestId: string;
  reminderMs?: number;
  ttlMs?: number;
};

export type FeatureApprovalState = StagedApprovalBaseState;

export const featureDecisionSignal = defineSignal<[{ decidedBy?: string }]>("featureDecision");
export const cancelFeatureRequest = defineSignal("cancelFeatureRequest");
export const featureApprovalState = defineQuery<FeatureApprovalState>("featureApprovalState");

export async function featureChangeApproval(input: FeatureApprovalInput): Promise<FeatureApprovalState> {
  return runStagedApproval({
    ...input,
    decisionSignal: featureDecisionSignal,
    cancelSignal: cancelFeatureRequest,
    stateQuery: featureApprovalState,
    fetch: getFeatureRequest,
    notify: notifyFeatureStage,
    apply: applyFeatureRequest,
    expire: expireFeatureRequest,
    revert: revertFeatureRequest,
  });
}

export type CalculatorPromotionInput = {
  requestId: string;
  reminderMs?: number;
  ttlMs?: number;
};

export type CalculatorPromotionState = {
  requestId: string;
  phase: "pending" | "applied" | "declined" | "expired" | "cancelled";
  currentStage: number;
  remindersSent: number;
};

export const calculatorPromotionDecisionSignal = defineSignal<[{ decidedBy?: string }]>(
  "calculatorPromotionDecision",
);
export const cancelCalculatorPromotionSignal = defineSignal("cancelCalculatorPromotion");
export const calculatorPromotionState = defineQuery<CalculatorPromotionState>("calculatorPromotionState");

export async function calculatorPromotionApproval(
  input: CalculatorPromotionInput,
): Promise<CalculatorPromotionState> {
  return (await runStagedApproval({
    ...input,
    decisionSignal: calculatorPromotionDecisionSignal,
    cancelSignal: cancelCalculatorPromotionSignal,
    stateQuery: calculatorPromotionState,
    fetch: getCalculatorPromotion,
    notify: notifyCalculatorPromotionStage,
    apply: applyCalculatorPromotion,
    expire: expireCalculatorPromotion,
    reverifyCancel: true,
  })) as CalculatorPromotionState;
}

export type MemoryChangeApprovalInput = {
  requestId: string;
  reminderMs?: number;
  ttlMs?: number;
};

export type MemoryChangeApprovalState = {
  requestId: string;
  phase: "pending" | "applied" | "declined" | "expired" | "cancelled";
  currentStage: number;
  remindersSent: number;
};

export const memoryChangeDecisionSignal = defineSignal<[{ decidedBy?: string }]>("memoryChangeDecision");
export const cancelMemoryChangeSignal = defineSignal("cancelMemoryChange");
export const memoryChangeState = defineQuery<MemoryChangeApprovalState>("memoryChangeState");

export async function memoryChangeApproval(
  input: MemoryChangeApprovalInput,
): Promise<MemoryChangeApprovalState> {
  return (await runStagedApproval({
    ...input,
    decisionSignal: memoryChangeDecisionSignal,
    cancelSignal: cancelMemoryChangeSignal,
    stateQuery: memoryChangeState,
    fetch: getMemoryChangeRequest,
    notify: notifyMemoryChangeStage,
    apply: applyMemoryChangeRequest,
    expire: expireMemoryChangeRequest,
    reverifyCancel: true,
  })) as MemoryChangeApprovalState;
}
