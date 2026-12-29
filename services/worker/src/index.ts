/** Starting and steering task workflows & Temporal playbook schedules, for the agents API (and tests). */
import {
  Client,
  Connection,
  ScheduleAlreadyRunning,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
} from "@temporalio/client";
import type { Duration } from "@temporalio/common";
import { OpenTelemetryWorkflowClientInterceptor } from "@temporalio/interceptors-opentelemetry";
import { createLogger, type CoreClient, type PlaybookRecord, type SupervisedWork } from "@conclave/harness";

const workerClientLog = createLogger("conclave.agents.worker_client");

import { createDataConverter } from "./codec.ts";
import {
  agentTask,
  type Answered,
  approvalDecided,
  calculatorPromotionApproval,
  calculatorPromotionDecisionSignal,
  cancelTask,
  type Decision,
  extractMemory,
  featureChangeApproval,
  featureDecisionSignal,
  memoryChangeApproval,
  memoryChangeDecisionSignal,
  type MemoryExtractWorkflowInput,
  questionAnswered,
  type ScheduledPlaybookInput,
  scheduledPlaybookTask,
  sessionTitle,
  type SessionTitleWorkflowInput,
  type Steer,
  steerTask,
  superviseJob,
  type TaskInput,
  type TaskState,
  type TaskThinkingLevel,
  taskState,
} from "./workflows.ts";

export const TASK_QUEUE = process.env.CONCLAVE_TASK_QUEUE ?? "conclave-agents";
export const SCHEDULE_PREFIX = "conclave-playbook:";
export const workflowIdFor = (rootTaskId: string) => `conclave-task-${rootTaskId}`;
export const sessionTitleWorkflowIdFor = (rootTaskId: string) => `conclave-title-${rootTaskId}`;
export const memoryExtractWorkflowIdFor = (rootTaskId: string, suffix = "turn") =>
  `conclave-mem-extract-${rootTaskId}-${suffix}`;
export const featureWorkflowIdFor = (requestId: string) => `conclave-feature-req-${requestId}`;
export const calculatorPromotionWorkflowIdFor = (requestId: string) =>
  `conclave-calc-promo-${requestId}`;
export const memoryChangeWorkflowIdFor = (requestId: string) =>
  `conclave-mem-change-${requestId}`;
export const jobWorkflowIdFor = (kind: string, id: string) => `conclave-job-${kind}-${id}`;

/** Unambiguous schedule ID using `:` delimiter so division_id/slug hyphens or `"global"` can never collide (M3). */
export const scheduleIdFor = (
  divisionId: string | null | undefined,
  slug: string,
) =>
  divisionId
    ? `conclave-playbook:div:${divisionId}:${slug}`
    : `conclave-playbook:global:${slug}`;

export type ScheduleStatus = {
  schedule_id: string;
  playbook_id?: string;
  division_id?: string | null;
  slug?: string;
  cron?: string | null;
  timezone?: string;
  paused: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  num_actions: number;
  running_actions: number;
};

export async function temporalClient(
  address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
): Promise<Client> {
  const connection = await Connection.connect({ address });
  return new Client({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE ?? "default",
    dataConverter: createDataConverter(),
    interceptors: {
      workflow: [new OpenTelemetryWorkflowClientInterceptor()],
    },
  });
}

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

export async function startSessionTitle(
  client: Client,
  input: SessionTitleWorkflowInput,
): Promise<string> {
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

export async function decide(
  client: Client,
  workflowId: string,
  decision: Decision,
): Promise<void> {
  await client.workflow.getHandle(workflowId).signal(approvalDecided, decision);
}

export async function answered(
  client: Client,
  workflowId: string,
  answer: Answered,
): Promise<void> {
  await client.workflow.getHandle(workflowId).signal(questionAnswered, answer);
}

export async function steer(
  client: Client,
  rootTaskId: string,
  s: Steer,
): Promise<void> {
  await client.workflow
    .getHandle(workflowIdFor(rootTaskId))
    .signal(steerTask, s);
}

export async function cancel(
  client: Client,
  rootTaskId: string,
): Promise<void> {
  await client.workflow.getHandle(workflowIdFor(rootTaskId)).signal(cancelTask);
}

/** The runs that have an open workflow, by root task id. */
export async function openRuns(client: Client): Promise<string[]> {
  const prefix = workflowIdFor("");
  const ids: string[] = [];
  for await (const wf of client.workflow.list({ query: `WorkflowType = "agentTask" AND ExecutionStatus = "Running"` })) {
    if (wf.workflowId.startsWith(prefix)) ids.push(wf.workflowId.slice(prefix.length));
  }
  return ids;
}

/** Whether a run's workflow still goes on. Throws WorkflowNotFoundError when Temporal doesn't know it (any more). */
export async function runIsOpen(client: Client, rootTaskId: string): Promise<boolean> {
  return (await client.workflow.getHandle(workflowIdFor(rootTaskId)).describe()).status.name === "RUNNING";
}

/** Ends the workflow of a run that was stopped and hasn't ended by itself: its worker is gone, or stuck. */
export async function terminate(client: Client, rootTaskId: string): Promise<void> {
  await client.workflow
    .getHandle(workflowIdFor(rootTaskId))
    .terminate("the run was stopped and did not end by itself");
}

export async function state(
  client: Client,
  rootTaskId: string,
): Promise<TaskState> {
  return client.workflow.getHandle(workflowIdFor(rootTaskId)).query(taskState);
}

/** How each kind of work that core has open is looked after. Approvals also listen for a decision. */
const APPROVALS = {
  feature: { workflow: featureChangeApproval, workflowId: featureWorkflowIdFor, decided: featureDecisionSignal },
  calculator: {
    workflow: calculatorPromotionApproval,
    workflowId: calculatorPromotionWorkflowIdFor,
    decided: calculatorPromotionDecisionSignal,
  },
  memory_change: {
    workflow: memoryChangeApproval,
    workflowId: memoryChangeWorkflowIdFor,
    decided: memoryChangeDecisionSignal,
  },
};
const isApproval = (kind: string): kind is keyof typeof APPROVALS => Object.hasOwn(APPROVALS, kind);

/**
 * See to it that this work has a running workflow. Its id follows from the work, so asking twice starts one. A workflow
 * that ended while core still has the work open is started again, and picks up from what core has.
 */
export async function ensureSupervised(client: Client, work: SupervisedWork, opts: { moved: boolean }): Promise<void> {
  const common = { taskQueue: TASK_QUEUE, workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE };
  try {
    if (!isApproval(work.kind)) {
      const { kind, id } = work;
      await client.workflow.start(superviseJob, { ...common, workflowId: jobWorkflowIdFor(kind, id), args: [{ kind, id }] });
      return;
    }
    const { workflow, workflowId, decided } = APPROVALS[work.kind];
    const start = { ...common, workflowId: workflowId(work.id), args: [{ requestId: work.id }] as [{ requestId: string }] };
    if (opts.moved) await client.workflow.signalWithStart(workflow, { ...start, signal: decided, signalArgs: [{}] });
    else await client.workflow.start(workflow, start);
  } catch (err) {
    if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
  }
}

/** Core has closed this work: let its approval workflow see that now rather than at its next reminder. */
export async function workClosed(client: Client, work: Pick<SupervisedWork, "kind" | "id">): Promise<void> {
  if (!isApproval(work.kind)) return;
  const { workflowId, decided } = APPROVALS[work.kind];
  try {
    await client.workflow.getHandle(workflowId(work.id)).signal(decided, {});
  } catch (err) {
    if (!(err instanceof WorkflowNotFoundError)) throw err; // it is over already
  }
}

function parseNoteMeta(note?: string): {
  playbookId?: string;
  version?: number;
  updatedAt?: string;
} {
  if (!note) return {};
  const idMatch = /\((pbk_[a-zA-Z0-9_-]+)\)/.exec(note);
  const verMatch = /\bv(\d+)\b/.exec(note);
  const updMatch = /\bupdated=([^\s)]+)/.exec(note);
  return {
    playbookId: idMatch?.[1],
    version: verMatch ? Number(verMatch[1]) : undefined,
    updatedAt: updMatch?.[1],
  };
}

function formatScheduleStatus(
  scheduleId: string,
  desc: Awaited<
    ReturnType<ReturnType<Client["schedule"]["getHandle"]>["describe"]>
  >,
  extra?: Partial<ScheduleStatus>,
): ScheduleStatus {
  const next = desc.info.nextActionTimes[0];
  const recent = desc.info.recentActions.at(-1);
  const lastAt = recent?.takenAt ?? recent?.scheduledAt;
  const actionArgs = (
    desc.action as { args?: [{ playbookId?: string }] } | undefined
  )?.args?.[0];
  return {
    schedule_id: scheduleId,
    playbook_id: extra?.playbook_id ?? actionArgs?.playbookId ?? parseNoteMeta(desc.state.note).playbookId,
    division_id: extra?.division_id,
    slug: extra?.slug,
    cron: extra?.cron,
    timezone: extra?.timezone ?? desc.spec.timezone,
    paused: desc.state.paused,
    next_run_at: next ? next.toISOString() : null,
    last_run_at: lastAt ? lastAt.toISOString() : null,
    num_actions: desc.info.numActionsTaken,
    running_actions: desc.info.runningActions.length,
  };
}

/** Create, update, pause, or delete the Temporal Schedule matching a playbook row. */
export async function syncPlaybookSchedule(
  client: Client,
  pb: PlaybookRecord,
  opts: { isReconcile?: boolean } = {},
): Promise<ScheduleStatus | null> {
  const scheduleId = scheduleIdFor(pb.division_id, pb.slug);
  const cron = (pb.schedule_cron ?? "").trim();
  const timezone = (pb.schedule_timezone ?? "America/New_York").trim();
  const handle = client.schedule.getHandle(scheduleId);

  if (!cron) {
    try {
      await handle.delete();
    } catch (err) {
      if (!(err instanceof ScheduleNotFoundError)) throw err;
    }
    return null;
  }

  const spec = { cronExpressions: [cron], timezone };
  const action = {
    type: "startWorkflow" as const,
    workflowType: scheduledPlaybookTask,
    taskQueue: TASK_QUEUE,
    args: [
      { playbookId: pb.playbook_id, triggerKind: "scheduled" },
    ] as [ScheduledPlaybookInput],
  };
  const catchupWindow = (process.env.CONCLAVE_SCHEDULE_CATCHUP_WINDOW ??
    "15 minutes") as Duration;
  const policies = {
    overlap: ScheduleOverlapPolicy.SKIP,
    catchupWindow,
    pauseOnFailure: false,
  };
  const updatedTag = pb.updated_at ? ` updated=${pb.updated_at}` : "";
  const stateObj = {
    paused: !pb.schedule_enabled,
    note: `Playbook ${pb.slug} v${pb.version} (${pb.playbook_id})${updatedTag}`,
  };

  try {
    await client.schedule.create({
      scheduleId,
      spec,
      action,
      policies,
      state: stateObj,
    });
  } catch (err) {
    if (!(err instanceof ScheduleAlreadyRunning)) throw err;
    await handle.update((prev) => {
      // During startup reconciliation, never clobber a newer live schedule update (H6).
      if (opts.isReconcile) {
        const meta = parseNoteMeta(prev.state.note);
        if (meta.version !== undefined && meta.version > pb.version) {
          return prev as unknown as Parameters<typeof handle.update>[0] extends (
            p: any,
          ) => infer R
            ? R
            : never;
        }
        if (
          meta.version === pb.version &&
          meta.updatedAt &&
          pb.updated_at &&
          meta.updatedAt > pb.updated_at
        ) {
          return prev as unknown as Parameters<typeof handle.update>[0] extends (
            p: any,
          ) => infer R
            ? R
            : never;
        }
      }
      return {
        ...prev,
        spec,
        action,
        policies,
        state: stateObj,
      };
    });
  }

  const desc = await handle.describe();
  return formatScheduleStatus(scheduleId, desc, {
    playbook_id: pb.playbook_id,
    division_id: pb.division_id,
    slug: pb.slug,
    cron,
    timezone,
  });
}

const scheduledIds = (playbooks: PlaybookRecord[]) =>
  new Set(playbooks.filter((pb) => (pb.schedule_cron ?? "").trim()).map((pb) => scheduleIdFor(pb.division_id, pb.slug)));

/** Whether a schedule was made from exactly this state of the playbook. */
function isCurrent(live: { note?: string; paused?: boolean } | undefined, pb: PlaybookRecord): boolean {
  const meta = parseNoteMeta(live?.note);
  return (
    pb.updated_at !== undefined &&
    meta.playbookId === pb.playbook_id &&
    meta.version === pb.version &&
    meta.updatedAt === pb.updated_at &&
    Boolean(live?.paused) === !pb.schedule_enabled
  );
}

/**
 * Reconcile every playbook from conclave-core into Temporal Schedules, pruning orphans and isolating per-item errors (H5).
 * With `onlyChanged`, schedules that are up to date already aren't written again. Returns the ones that were written.
 */
export async function reconcilePlaybookSchedules(
  client: Client,
  core: CoreClient,
  opts: { onlyChanged?: boolean } = {},
): Promise<ScheduleStatus[]> {
  const live = new Map<string, { note?: string; paused?: boolean }>();
  if (opts.onlyChanged) for await (const s of client.schedule.list()) live.set(s.scheduleId, s.state ?? {});
  const playbooks = await core.listPlaybooks();
  const activeIds = scheduledIds(playbooks);
  const results: ScheduleStatus[] = [];
  for (const pb of playbooks) {
    const sid = scheduleIdFor(pb.division_id, pb.slug);
    if (opts.onlyChanged && (activeIds.has(sid) ? isCurrent(live.get(sid), pb) : !live.has(sid))) continue;
    try {
      const st = await syncPlaybookSchedule(client, pb, { isReconcile: true });
      if (st) results.push(st);
    } catch (err) {
      workerClientLog.warn(`skipping schedule sync for playbook ${pb.playbook_id} (${pb.slug})`, {
        event: "schedules.sync_skipped",
        fields: { playbook_id: pb.playbook_id },
        error: err,
      });
    }
  }
  // Prune any orphaned Conclave schedules (both current `:` prefix and legacy `-` prefix) absent from active playbooks.
  try {
    let latestIds: Set<string> | undefined;
    for await (const summary of client.schedule.list()) {
      const sid = summary.scheduleId;
      if (
        !sid.startsWith(SCHEDULE_PREFIX) &&
        !sid.startsWith("conclave-playbook-")
      ) {
        continue;
      }
      // A playbook may have been given its schedule since the first look.
      if (!activeIds.has(sid) && !(latestIds ??= scheduledIds(await core.listPlaybooks())).has(sid)) {
        await client.schedule
          .getHandle(sid)
          .delete()
          .catch(() => undefined);
      }
    }
  } catch (err) {
    workerClientLog.warn("orphan schedule prune warning", {
      event: "schedules.orphan_prune_warn",
      error: err,
    });
  }
  return results;
}

/** List live Conclave playbook schedules from Temporal without invoking KMS decrypt on every schedule (M6). */
export async function listPlaybookSchedules(
  client: Client,
  filterIds?: ReadonlySet<string>,
): Promise<ScheduleStatus[]> {
  const out: ScheduleStatus[] = [];
  for await (const summary of client.schedule.list()) {
    const sid = summary.scheduleId;
    if (!sid.startsWith(SCHEDULE_PREFIX) && !sid.startsWith("conclave-playbook-")) {
      continue;
    }
    if (filterIds && !filterIds.has(sid)) continue;
    const next = summary.info?.nextActionTimes?.[0];
    const recent = summary.info?.recentActions?.at(-1);
    const lastAt = recent?.takenAt ?? recent?.scheduledAt;
    const noteMeta = parseNoteMeta(summary.state?.note);
    out.push({
      schedule_id: sid,
      playbook_id: noteMeta.playbookId,
      timezone: summary.spec?.timezone,
      paused: Boolean(summary.state?.paused),
      next_run_at: next ? next.toISOString() : null,
      last_run_at: lastAt ? lastAt.toISOString() : null,
      num_actions: summary.info?.recentActions?.length ?? 0,
      running_actions: 0,
    });
  }
  return out;
}

/** Immediately fire a Temporal Schedule (respecting SKIP overlap policy). */
export async function triggerPlaybookSchedule(
  client: Client,
  scheduleId: string,
): Promise<void> {
  await client.schedule
    .getHandle(scheduleId)
    .trigger(ScheduleOverlapPolicy.SKIP);
}

export {
  createDataConverter,
  createPayloadCodec,
  KmsPayloadCodec,
  LocalAesPayloadCodec,
} from "./codec.ts";
export type {
  Decision,
  MemoryExtractWorkflowInput,
  SessionTitleWorkflowInput,
  Steer,
  TaskState,
};
