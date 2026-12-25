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
  sleep,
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

const {
  finish,
  triggerPlaybookRun,
  getFeatureRequest,
  notifyFeatureStage,
  expireFeatureRequest,
  getCalculatorPromotion,
  notifyCalculatorPromotionStage,
  expireCalculatorPromotion,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  retry: { initialInterval: "2 seconds", maximumAttempts: 20 },
});

/** M6: Apply and revert must never give up during a prolonged core outage and leave a time-boxed rollout permanent. */
const {
  applyFeatureRequest,
  revertFeatureRequest,
  applyCalculatorPromotion,
} = proxyActivities<typeof activities>({
  startToCloseTimeout: "2 minutes",
  retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumInterval: "5 minutes" },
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

// ---------------------------------------------------------------- feature flag approval workflow

export type FeatureApprovalInput = {
  requestId: string;
  /** Optional overrides (primarily for tests) in milliseconds. */
  reminderMs?: number;
  ttlMs?: number;
};

export type FeatureApprovalState = {
  requestId: string;
  phase: "pending" | "scheduled" | "applied" | "waiting_revert" | "reverted" | "declined" | "expired" | "cancelled";
  currentStage: number;
  remindersSent: number;
};

export const featureDecisionSignal = defineSignal<[{ decidedBy?: string }]>("featureDecision");
export const cancelFeatureRequest = defineSignal("cancelFeatureRequest");
export const featureApprovalState = defineQuery<FeatureApprovalState>("featureApprovalState");

/**
 * Durable multi-stage approval workflow for feature flag changes:
 * 1. Sleeps with zero workers held while waiting for each configured owner/role/compliance approval stage.
 * 2. Sends periodic SLA reminders and auto-expires unapproved requests after the configured TTL.
 * 3. Never trusts signal payloads blindly—always re-reads authoritative decision state from conclave-core.
 * 4. Supports scheduled future go-lives (`scheduled_for`) and time-boxed rollouts (`expires_at`) that auto-revert.
 */
export async function featureChangeApproval(
  input: FeatureApprovalInput,
): Promise<FeatureApprovalState> {
  let decisionSeq = 0;
  let cancelled = false;
  const st: FeatureApprovalState = {
    requestId: input.requestId,
    phase: "pending",
    currentStage: 0,
    remindersSent: 0,
  };

  setHandler(featureDecisionSignal, () => {
    decisionSeq += 1;
  });
  setHandler(cancelFeatureRequest, () => {
    cancelled = true;
  });
  setHandler(featureApprovalState, () => st);

  let req = await getFeatureRequest(input.requestId);
  st.currentStage = req.current_stage ?? 0;

  const reminderMs =
    input.reminderMs ?? Math.max(1, req.approval_policy?.reminder_hours ?? 24) * 60 * 60 * 1000;
  const ttlMs =
    input.ttlMs ?? Math.max(1, req.approval_policy?.ttl_hours ?? 168) * 60 * 60 * 1000;
  const deadline = Date.now() + ttlMs;

  // Stage-by-stage approval wait loop (only if request starts pending).
  let lastStageNotified = -1;
  while (req.status === "pending") {
    if (cancelled) {
      st.phase = "cancelled";
      return st;
    }
    st.phase = "pending";
    st.currentStage = req.current_stage ?? 0;

    // Ensure current stage approvers have been notified (idempotent via dedupe_key in core).
    if (lastStageNotified !== st.currentStage) {
      await notifyFeatureStage(input.requestId, false);
      lastStageNotified = st.currentStage;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      await expireFeatureRequest(input.requestId);
      st.phase = "expired";
      return st;
    }

    const waitMs = Math.min(reminderMs, remaining);
    const seenSeq = decisionSeq;
    const woke = await condition(() => decisionSeq > seenSeq || cancelled, waitMs);

    if (cancelled) {
      st.phase = "cancelled";
      return st;
    }

    req = await getFeatureRequest(input.requestId);
    if (req.status === "pending") {
      if (!woke && Date.now() < deadline) {
        await notifyFeatureStage(input.requestId, true);
        st.remindersSent += 1;
      }
      continue;
    }
    break;
  }

  if (req.status === "declined") {
    st.phase = "declined";
    return st;
  }
  if (req.status === "expired") {
    st.phase = "expired";
    return st;
  }
  if (req.status === "cancelled" || cancelled) {
    st.phase = "cancelled";
    return st;
  }

  // Optional scheduled future rollout wait.
  if (req.status === "scheduled" || (req.status === "approved" && req.scheduled_for)) {
    const targetMs = req.scheduled_for ? Date.parse(req.scheduled_for) : 0;
    const delay = targetMs - Date.now();
    if (delay > 0) {
      st.phase = "scheduled";
      await condition(() => cancelled, delay);
      if (cancelled) {
        st.phase = "cancelled";
        return st;
      }
      req = await getFeatureRequest(input.requestId);
      if (req.status === "cancelled") {
        st.phase = "cancelled";
        return st;
      }
    }
  }

  // Apply the approved feature change (idempotent if already applied).
  if (req.status !== "applied") {
    req = await applyFeatureRequest(input.requestId);
  }
  st.phase = "applied";

  // Optional time-boxed pilot auto-revert wait (always honors expiry once applied; newer manual edits are preserved by core version check).
  if (req.expires_at && !req.reverted_at) {
    const expMs = Date.parse(req.expires_at);
    const ttlLeft = expMs - Date.now();
    if (ttlLeft > 0) {
      st.phase = "waiting_revert";
      await sleep(ttlLeft);
    }
    await revertFeatureRequest(input.requestId);
    st.phase = "reverted";
  }

  return st;
}

// ---------------------------------------------------------------- calculator promotion approval workflow

export type CalculatorPromotionInput = {
  requestId: string;
  /** Optional overrides (primarily for tests) in milliseconds. */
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
export const calculatorPromotionState = defineQuery<CalculatorPromotionState>(
  "calculatorPromotionState",
);

/**
 * Durable multi-stage approval workflow for calculator library promotions & shared discovery opt-in:
 * 1. Sleeps with zero workers held while awaiting each configured approval stage (SoD enforced in core).
 * 2. Sends periodic SLA reminders and auto-expires unapproved requests after the configured TTL.
 * 3. Re-reads authoritative state from conclave-core after every wakeup (never trusts signal payloads).
 * 4. Idempotently applies approved promotions even if core's inline apply was interrupted.
 */
export async function calculatorPromotionApproval(
  input: CalculatorPromotionInput,
): Promise<CalculatorPromotionState> {
  let decisionSeq = 0;
  let cancelled = false;
  const st: CalculatorPromotionState = {
    requestId: input.requestId,
    phase: "pending",
    currentStage: 0,
    remindersSent: 0,
  };

  setHandler(calculatorPromotionDecisionSignal, () => {
    decisionSeq += 1;
  });
  setHandler(cancelCalculatorPromotionSignal, () => {
    cancelled = true;
  });
  setHandler(calculatorPromotionState, () => st);

  let req = await getCalculatorPromotion(input.requestId);
  st.currentStage = req.current_stage ?? 0;

  const reminderMs =
    input.reminderMs ?? Math.max(1, req.reminder_hours ?? 24) * 60 * 60 * 1000;
  const ttlMs =
    input.ttlMs ?? Math.max(1, req.ttl_hours ?? 168) * 60 * 60 * 1000;
  // Compute deadline from authoritative `created_at` when running on policy TTL (keep explicit test `ttlMs` relative to start).
  const parsedCreated =
    input.ttlMs === undefined && req.created_at ? Date.parse(req.created_at) : Number.NaN;
  const deadline = Number.isFinite(parsedCreated) ? parsedCreated + ttlMs : Date.now() + ttlMs;
  const maxPollMs = Math.min(reminderMs, 5 * 60 * 1000);
  let nextReminderAt = Date.now() + reminderMs;

  let lastStageNotified = -1;
  while (req.status === "pending") {
    if (cancelled) {
      // Never trust a cancel signal blindly: re-read authoritative state from core first.
      req = await getCalculatorPromotion(input.requestId);
      if (req.status !== "pending") break;
      cancelled = false;
    }
    st.phase = "pending";
    st.currentStage = req.current_stage ?? 0;

    if (lastStageNotified !== st.currentStage) {
      await notifyCalculatorPromotionStage(input.requestId, false);
      lastStageNotified = st.currentStage;
      nextReminderAt = Date.now() + reminderMs;
    }

    const now = Date.now();
    const remaining = deadline - now;
    if (remaining <= 0) {
      await expireCalculatorPromotion(input.requestId);
      st.phase = "expired";
      return st;
    }

    const untilReminder = Math.max(1, nextReminderAt - now);
    const waitMs = Math.min(maxPollMs, untilReminder, remaining);
    const seenSeq = decisionSeq;
    const woke = await condition(() => decisionSeq > seenSeq || cancelled, waitMs);

    req = await getCalculatorPromotion(input.requestId);
    if (req.status === "pending") {
      if (cancelled) {
        // Core is still pending despite cancel signal; ignore spurious cancel signal and keep watching.
        cancelled = false;
      }
      if (!woke && Date.now() >= nextReminderAt && Date.now() < deadline) {
        await notifyCalculatorPromotionStage(input.requestId, true);
        st.remindersSent += 1;
        nextReminderAt = Date.now() + reminderMs;
      }
      continue;
    }
    break;
  }

  if (req.status === "declined") {
    st.phase = "declined";
    return st;
  }
  if (req.status === "expired") {
    st.phase = "expired";
    return st;
  }
  if (req.status === "cancelled") {
    st.phase = "cancelled";
    return st;
  }

  if (req.status !== "applied") {
    await applyCalculatorPromotion(input.requestId);
  }
  st.phase = "applied";
  return st;
}
