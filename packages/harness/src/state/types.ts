export type TaskStep = {
  stepId: string;
  rootTaskId: string;
  taskId: string;
  role: string;
  tool: string;
  label: string;
  replaySafe: boolean;
  status: "running" | "waiting" | "queued" | "done" | "failed";
  argsPreview?: string;
  detail?: string;
  error?: string;
  childTaskId?: string;
  title?: string;
  createdAt?: string;
  startedAt?: string;
  endedAt?: string;
};
export const ENDED: ReadonlySet<string> = new Set(["done", "failed", "cancelled"]);

export type RunActivity = {
  held: boolean;
  steps: number;
  lastStepAt?: string;
  tool?: string;
  toolStatus?: TaskStep["status"];
};

export type TaskSteer = {
  steerId: string;
  rootTaskId: string;
  author: string;
  text: string;
  mode?: "steer" | "follow_up";
  applied: boolean;
  createdAt?: string;
};

export type NewSteer = Omit<TaskSteer, "applied" | "createdAt"> & { applied?: boolean };

export class LeaseHeld extends Error {}
export class LeaseLost extends Error {}

export interface Lease {
  readonly token: number;
  assertValid(): void;
  renew(): Promise<void>;
  release(): Promise<void>;
}

export interface LeaseStore {
  acquire(rootTaskId: string, holder: string): Promise<Lease>;
}

export type CallWake = { kind: "approval" | "question"; key: string; piTaskId: string; status: string };

export interface ParkStore {
  record(approvalId: string, workflowId: string, piTaskId: string): Promise<void>;
  lookup(approvalId: string): Promise<{ workflowId: string; piTaskId: string } | undefined>;
  lookupAll(approvalId: string): Promise<{ workflowId: string; piTaskId: string }[]>;
  addWake(workflowId: string, wake: CallWake): Promise<void>;
  wakes(workflowId: string): Promise<CallWake[]>;
}

export interface StepStore {
  upsertStep(step: TaskStep): Promise<void>;
  listSteps(rootTaskId: string): Promise<TaskStep[]>;
  activity(rootTaskIds: string[]): Promise<Record<string, RunActivity>>;
}

export interface SteerStore {
  addSteer(steer: NewSteer): Promise<TaskSteer>;
  pendingSteers(rootTaskId: string): Promise<TaskSteer[]>;
  markSteerApplied(steerId: string): Promise<void>;
  listSteers(rootTaskId: string): Promise<TaskSteer[]>;
}
