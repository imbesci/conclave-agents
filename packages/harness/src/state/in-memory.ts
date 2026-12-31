import { TTL_MS, TimedLease } from "./postgres/leases.ts";
import {
  type LeaseStore,
  type ParkStore,
  type StepStore,
  type SteerStore,
  type CallWake,
  type TaskStep,
  type TaskSteer,
  type Lease,
  LeaseHeld,
  ENDED,
  type RunActivity,
  type NewSteer,
} from "./types.ts";

export class MemoryState implements LeaseStore, ParkStore, StepStore, SteerStore {
  private readonly leases = new Map<string, { holder: string; token: number; expiresAt: number }>();
  readonly parks = new Map<string, { workflowId: string; piTaskId: string }[]>();
  private readonly callWakes = new Map<string, CallWake[]>();
  readonly steps = new Map<string, TaskStep & { updatedAt?: string }>();
  readonly steers = new Map<string, TaskSteer>();

  async acquire(rootTaskId: string, holder: string): Promise<Lease> {
    const now = Date.now();
    const cur = this.leases.get(rootTaskId);
    if (cur && cur.expiresAt > now && cur.holder !== holder)
      throw new LeaseHeld(`task ${rootTaskId} is running elsewhere`);
    const token = (cur?.token ?? 0) + 1;
    this.leases.set(rootTaskId, { holder, token, expiresAt: now + TTL_MS });
    return new TimedLease(
      token,
      async () => {
        const l = this.leases.get(rootTaskId);
        if (!l || l.token !== token) return false;
        l.expiresAt = Date.now() + TTL_MS;
        return true;
      },
      async () => {
        const l = this.leases.get(rootTaskId);
        if (l?.token === token) l.expiresAt = 0;
      },
      now,
    );
  }

  async record(approvalId: string, workflowId: string, piTaskId: string): Promise<void> {
    const list = this.parks.get(approvalId) ?? [];
    const idx = list.findIndex((p) => p.piTaskId === piTaskId);
    if (idx >= 0) list[idx] = { workflowId, piTaskId };
    else list.push({ workflowId, piTaskId });
    this.parks.set(approvalId, list);
  }

  async lookup(approvalId: string) {
    return this.parks.get(approvalId)?.[0];
  }

  async lookupAll(approvalId: string) {
    return [...(this.parks.get(approvalId) ?? [])];
  }

  async addWake(workflowId: string, wake: CallWake): Promise<void> {
    const list = this.callWakes.get(workflowId) ?? [];
    if (!list.some((w) => w.kind === wake.kind && w.key === wake.key && w.piTaskId === wake.piTaskId))
      list.push(wake);
    this.callWakes.set(workflowId, list);
  }

  async wakes(workflowId: string): Promise<CallWake[]> {
    return [...(this.callWakes.get(workflowId) ?? [])];
  }

  async upsertStep(step: TaskStep): Promise<void> {
    const prev = this.steps.get(step.stepId);
    const now = new Date().toISOString();
    this.steps.set(step.stepId, {
      ...step,
      argsPreview: step.argsPreview || prev?.argsPreview,
      detail:
        step.detail ||
        ((prev?.status === "waiting" || prev?.status === "queued") && step.status !== prev.status
          ? undefined
          : prev?.detail),
      childTaskId: step.childTaskId || prev?.childTaskId,
      error: step.status === "done" ? undefined : step.error || prev?.error,
      title: prev?.title || step.title,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      startedAt: prev?.startedAt ?? step.startedAt ?? (step.status === "queued" ? undefined : now),
      endedAt: ENDED.has(step.status) ? (prev?.endedAt ?? step.endedAt ?? now) : undefined,
    });
  }

  async listSteps(rootTaskId: string): Promise<TaskStep[]> {
    return [...this.steps.values()]
      .filter((s) => s.rootTaskId === rootTaskId)
      .map(({ updatedAt, ...s }) => ({
        ...s,
        startedAt: s.startedAt ?? (s.status === "queued" ? undefined : s.createdAt),
        endedAt: s.endedAt ?? (ENDED.has(s.status) ? (updatedAt ?? s.createdAt) : undefined),
      }));
  }

  async activity(rootTaskIds: string[]): Promise<Record<string, RunActivity>> {
    return Object.fromEntries(
      rootTaskIds.map((id) => {
        const steps = [...this.steps.values()].filter((s) => s.rootTaskId === id);
        const at = (s: TaskStep & { updatedAt?: string }) => s.updatedAt ?? s.createdAt ?? "";
        const last = steps.reduce<(typeof steps)[number] | undefined>(
          (a, s) => (a && at(a) > at(s) ? a : s),
          undefined,
        );
        return [
          id,
          {
            held: (this.leases.get(id)?.expiresAt ?? 0) > Date.now(),
            steps: steps.length,
            ...(last ? { lastStepAt: at(last), tool: last.tool, toolStatus: last.status } : {}),
          },
        ];
      }),
    );
  }

  async addSteer(steer: NewSteer): Promise<TaskSteer> {
    const full: TaskSteer = {
      ...steer,
      mode: steer.mode === "follow_up" ? "follow_up" : "steer",
      applied: steer.applied === true,
      createdAt: new Date().toISOString(),
    };
    this.steers.set(steer.steerId, full);
    return full;
  }

  async pendingSteers(rootTaskId: string): Promise<TaskSteer[]> {
    return [...this.steers.values()].filter((s) => s.rootTaskId === rootTaskId && !s.applied);
  }

  async markSteerApplied(steerId: string): Promise<void> {
    const s = this.steers.get(steerId);
    if (s) s.applied = true;
  }

  async listSteers(rootTaskId: string): Promise<TaskSteer[]> {
    return [...this.steers.values()].filter((s) => s.rootTaskId === rootTaskId);
  }
}
