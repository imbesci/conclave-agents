/**
 * The agents' own small database:
 * - harness_lease: one writer per task's storage
 * - parked_call: which Pi task is waiting on which approval, so a decision can be routed back after any restart
 * - call_wake: decisions and settled questions, read by a run that is still at work (Temporal wakes one that sleeps)
 * - task_step: live step timeline (tool name, replay safety, status) shown in the Task Detail UI
 * - task_steer: queued mid-task steer messages injected into Pi Durable after the current tool round
 */
import type { Storage } from "@earendil-works/pi-durable";
import { Signer } from "@aws-sdk/rds-signer";
import pg from "pg";

import { createLogger } from "./observability.ts";

const stateLog = createLogger("conclave.agents.state");

export const SCHEMA = `
create table if not exists harness_lease (
  root_task_id text primary key,
  holder       text not null,
  token        bigint not null,
  expires_at   timestamptz not null
);
create table if not exists parked_call (
  approval_id  text not null,
  workflow_id  text not null,
  pi_task_id   text not null,
  created_at   timestamptz not null default now(),
  primary key (approval_id, pi_task_id)
);
do $$
declare pk_cols int;
begin
  select count(*) into pk_cols
  from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
  where i.indrelid = 'parked_call'::regclass and i.indisprimary;
  if pk_cols = 1 then
    alter table parked_call drop constraint parked_call_pkey;
    alter table parked_call add primary key (approval_id, pi_task_id);
  end if;
end $$;
create table if not exists call_wake (
  workflow_id  text not null,
  kind         text not null,
  key          text not null,
  pi_task_id   text not null,
  status       text not null,
  created_at   timestamptz not null default now(),
  primary key (workflow_id, kind, key, pi_task_id)
);
create table if not exists task_step (
  step_id      text primary key,
  root_task_id text not null,
  task_id      text not null,
  role         text not null,
  tool         text not null,
  label        text not null,
  replay_safe  boolean not null default true,
  status       text not null default 'running',
  args_preview text not null default '',
  detail       text not null default '',
  error        text not null default '',
  child_task_id text not null default '',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
alter table task_step add column if not exists args_preview text not null default '';
alter table task_step add column if not exists detail text not null default '';
alter table task_step add column if not exists error text not null default '';
alter table task_step add column if not exists child_task_id text not null default '';
alter table task_step add column if not exists title text not null default '';
alter table task_step add column if not exists started_at timestamptz;
alter table task_step add column if not exists ended_at timestamptz;
create index if not exists task_step_root_idx on task_step (root_task_id, created_at);
create table if not exists task_steer (
  steer_id     text primary key,
  root_task_id text not null,
  author       text not null,
  text         text not null,
  mode         text not null default 'steer',
  applied      boolean not null default false,
  created_at   timestamptz not null default now()
);
alter table task_steer add column if not exists mode text not null default 'steer';
create index if not exists task_steer_root_idx on task_steer (root_task_id, created_at);
`;

export type TaskStep = {
  stepId: string;
  rootTaskId: string;
  taskId: string;
  role: string;
  tool: string;
  label: string;
  replaySafe: boolean;
  /** "waiting" is for a person's approval, "queued" for a free slot. */
  status: "running" | "waiting" | "queued" | "done" | "failed";
  argsPreview?: string;
  detail?: string;
  error?: string;
  /** On a `delegate` step: the subagent's task, whose own steps have it as their `taskId`. */
  childTaskId?: string;
  /** On a `delegate` step: what the lead calls the work. */
  title?: string;
  /** When the step was first heard of, in line for a slot or at work. */
  createdAt?: string;
  /** When it first did something other than queue. Kept from the first time it is said, also across restarts. */
  startedAt?: string;
  endedAt?: string;
};

/** Statuses a step doesn't come back from. */
const ENDED: ReadonlySet<string> = new Set(["done", "failed", "cancelled"]);

/** Whether a run is still being worked on. Says nothing of what about: it is shown to people outside the run's room. */
export type RunActivity = {
  /** A worker holds the run: it is there, though the agent in it may still be stuck. */
  held: boolean;
  steps: number;
  /** When a step of it last began, changed or ended. */
  lastStepAt?: string;
  /** The tool of that step, and whether it still runs. */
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

/** `applied` for a message that reached the run another way and is only kept for the record. */
export type NewSteer = Omit<TaskSteer, "applied" | "createdAt"> & { applied?: boolean };

export class LeaseHeld extends Error {}
export class LeaseLost extends Error {}

export interface Lease {
  readonly token: number;
  /** Throws once the lease may have passed to someone else. Checked before every storage commit. */
  assertValid(): void;
  renew(): Promise<void>;
  release(): Promise<void>;
}

export interface LeaseStore {
  acquire(rootTaskId: string, holder: string): Promise<Lease>;
}

/** What a waiting call hears: how its approval was decided, or that its question is settled. */
export type CallWake = { kind: "approval" | "question"; key: string; piTaskId: string; status: string };

export interface ParkStore {
  record(approvalId: string, workflowId: string, piTaskId: string): Promise<void>;
  lookup(approvalId: string): Promise<{ workflowId: string; piTaskId: string } | undefined>;
  lookupAll(approvalId: string): Promise<{ workflowId: string; piTaskId: string }[]>;
  /** Keep a wake where the run finds it while it is at work. Saying it twice changes nothing. */
  addWake(workflowId: string, wake: CallWake): Promise<void>;
  wakes(workflowId: string): Promise<CallWake[]>;
}

export interface StepStore {
  upsertStep(step: TaskStep): Promise<void>;
  listSteps(rootTaskId: string): Promise<TaskStep[]>;
  /** By run. One that nothing is known of has nobody holding it and no steps. */
  activity(rootTaskIds: string[]): Promise<Record<string, RunActivity>>;
}

export interface SteerStore {
  addSteer(steer: NewSteer): Promise<TaskSteer>;
  pendingSteers(rootTaskId: string): Promise<TaskSteer[]>;
  markSteerApplied(steerId: string): Promise<void>;
  listSteers(rootTaskId: string): Promise<TaskSteer[]>;
}

const TTL_MS = Number(process.env.CONCLAVE_LEASE_TTL_MS ?? 45_000);
const MARGIN_MS = 5_000;

class TimedLease implements Lease {
  readonly token: number;
  private validUntil: number;
  private readonly doRenew: () => Promise<boolean>;
  private readonly doRelease: () => Promise<void>;

  constructor(token: number, doRenew: () => Promise<boolean>, doRelease: () => Promise<void>, startedAt: number) {
    this.token = token;
    this.doRenew = doRenew;
    this.doRelease = doRelease;
    this.validUntil = startedAt + TTL_MS - MARGIN_MS;
  }

  assertValid(): void {
    if (Date.now() > this.validUntil) throw new LeaseLost("harness lease expired; another worker may own this task now");
  }

  async renew(): Promise<void> {
    const startedAt = Date.now();
    this.validUntil = (await this.doRenew()) ? startedAt + TTL_MS - MARGIN_MS : 0;
  }

  async release(): Promise<void> {
    this.validUntil = 0;
    await this.doRelease();
  }
}

function resolveDbPoolMax(): number {
  const raw = Number(process.env.CONCLAVE_AGENTS_DB_POOL_MAX ?? 20);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 20;
}

const CONCURRENT_INDEXES: ReadonlyArray<{ name: string; ddl: string }> = [
  {
    name: "task_step_root_updated_idx",
    ddl: "create index concurrently if not exists task_step_root_updated_idx on task_step (root_task_id, updated_at desc, created_at desc)",
  },
];

export class PgState implements LeaseStore, ParkStore, StepStore, SteerStore {
  readonly pool: pg.Pool;

  constructor(url = process.env.CONCLAVE_AGENTS_DB_URL ?? "postgresql://postgres@localhost:5432/conclave_agents") {
    const max = resolveDbPoolMax();
    if (process.env.CONCLAVE_AGENTS_DB_IAM === "1") {
      const u = new URL(url);
      const signer = new Signer({
        hostname: u.hostname,
        port: Number(u.port || 5432),
        username: decodeURIComponent(u.username),
        region: process.env.AWS_REGION,
      });
      this.pool = new pg.Pool({ connectionString: url, max, password: () => signer.getAuthToken(), ssl: { rejectUnauthorized: true } });
    } else {
      this.pool = new pg.Pool({ connectionString: url, max });
    }
    // Pass2-#24: Prevent idle DB disconnects from crashing the Node process with unhandled 'error' events!
    this.pool.on("error", (err) => {
      stateLog.warn("conclave-agents pg pool idle client error", {
        event: "state.pg_pool_error",
        error: err,
      });
    });
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    let destroyClient = false;
    try {
      // Poll pg_try_advisory_lock in client code instead of blocking inside pg_advisory_lock: a blocked
      // server-side lock statement holds a snapshot that deadlocks with CREATE INDEX CONCURRENTLY!
      // Wait patiently (no short timeout that would fail sibling startups during a large initial index build).
      let locked = false;
      while (!locked) {
        const res = await client.query<{ locked: boolean }>(
          "select pg_try_advisory_lock(hashtext('conclave_agents_schema_migrate')) as locked",
        );
        locked = Boolean(res.rows[0]?.locked);
        if (locked) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      try {
        await client.query("begin");
        try {
          await client.query(SCHEMA);
          await client.query("commit");
        } catch (err) {
          await client.query("rollback").catch(() => {
            destroyClient = true;
          });
          throw err;
        }
        // Build concurrent indexes in autocommit mode outside the transaction block so live writes
        // to task_step are never blocked behind a SHARE lock during rolling startup. Drop any invalid
        // leftover index from a prior aborted build before recreating.
        for (const idx of CONCURRENT_INDEXES) {
          const invalid = await client.query<{ invalid: boolean }>(
            `select not i.indisvalid as invalid
               from pg_index i
               join pg_class c on c.oid = i.indexrelid
               join pg_namespace n on n.oid = c.relnamespace
              where c.relname = $1 and n.nspname = current_schema()`,
            [idx.name],
          );
          if (invalid.rows[0]?.invalid) {
            await client.query(`drop index concurrently if exists ${idx.name}`);
          }
          await client.query(idx.ddl);
        }
      } finally {
        await client
          .query(
            "select pg_advisory_unlock(hashtext('conclave_agents_schema_migrate'))",
          )
          .catch(() => {
            destroyClient = true;
          });
      }
    } finally {
      client.release(destroyClient);
    }
  }

  async withAdvisoryLock<T>(
    lockName: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    let destroyClient = false;
    try {
      await client.query("select pg_advisory_lock(hashtext($1))", [lockName]);
      try {
        return await fn();
      } finally {
        await client
          .query("select pg_advisory_unlock(hashtext($1))", [lockName])
          .catch(() => {
            destroyClient = true;
          });
      }
    } finally {
      client.release(destroyClient);
    }
  }

  async acquire(rootTaskId: string, holder: string): Promise<Lease> {
    const startedAt = Date.now();
    const { rows } = await this.pool.query(
      `insert into harness_lease (root_task_id, holder, token, expires_at)
       values ($1, $2, 1, now() + make_interval(secs => $3))
       on conflict (root_task_id) do update
         set holder = excluded.holder, token = harness_lease.token + 1, expires_at = excluded.expires_at
         where harness_lease.expires_at < now() or harness_lease.holder = excluded.holder
       returning token`,
      [rootTaskId, holder, TTL_MS / 1000],
    );
    if (rows.length === 0) throw new LeaseHeld(`task ${rootTaskId} is running on another worker`);
    const token = Number(rows[0].token);
    return new TimedLease(
      token,
      async () =>
        (
          await this.pool.query(
            "update harness_lease set expires_at = now() + make_interval(secs => $3) where root_task_id = $1 and token = $2",
            [rootTaskId, token, TTL_MS / 1000],
          )
        ).rowCount === 1,
      async () => {
        await this.pool.query("update harness_lease set expires_at = now() where root_task_id = $1 and token = $2", [rootTaskId, token]);
      },
      startedAt,
    );
  }

  async record(approvalId: string, workflowId: string, piTaskId: string): Promise<void> {
    await this.pool.query(
      `insert into parked_call (approval_id, workflow_id, pi_task_id) values ($1, $2, $3)
       on conflict (approval_id, pi_task_id) do update set workflow_id = excluded.workflow_id`,
      [approvalId, workflowId, piTaskId],
    );
  }

  async lookup(approvalId: string): Promise<{ workflowId: string; piTaskId: string } | undefined> {
    const all = await this.lookupAll(approvalId);
    return all[0];
  }

  async lookupAll(approvalId: string): Promise<{ workflowId: string; piTaskId: string }[]> {
    const { rows } = await this.pool.query(
      "select workflow_id, pi_task_id from parked_call where approval_id = $1 order by created_at",
      [approvalId],
    );
    return rows.map((r) => ({ workflowId: r.workflow_id, piTaskId: r.pi_task_id }));
  }

  async addWake(workflowId: string, wake: CallWake): Promise<void> {
    await this.pool.query(
      "insert into call_wake (workflow_id, kind, key, pi_task_id, status) values ($1, $2, $3, $4, $5) on conflict do nothing",
      [workflowId, wake.kind, wake.key, wake.piTaskId, wake.status],
    );
  }

  async wakes(workflowId: string): Promise<CallWake[]> {
    const { rows } = await this.pool.query(
      "select kind, key, pi_task_id, status from call_wake where workflow_id = $1 order by created_at",
      [workflowId],
    );
    return rows.map((r) => ({ kind: r.kind, key: r.key, piTaskId: r.pi_task_id, status: r.status }));
  }

  async upsertStep(step: TaskStep): Promise<void> {
    await this.pool.query(
      `insert into task_step (step_id, root_task_id, task_id, role, tool, label, replay_safe, status, args_preview, detail, error, child_task_id,
                              title, started_at, ended_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               coalesce($14::timestamptz, case when $8::text <> 'queued' then now() end),
               case when $8::text in ('done', 'failed', 'cancelled') then coalesce($15::timestamptz, now()) end)
       on conflict (step_id) do update
         set status = excluded.status,
             label = excluded.label,
             args_preview = case when excluded.args_preview <> '' then excluded.args_preview else task_step.args_preview end,
             detail = case when excluded.detail <> '' then excluded.detail
                           when task_step.status in ('waiting', 'queued') and excluded.status <> task_step.status then ''
                           else task_step.detail end,
             error = case when excluded.status = 'done' then '' when excluded.error <> '' then excluded.error else task_step.error end,
             child_task_id = case when excluded.child_task_id <> '' then excluded.child_task_id else task_step.child_task_id end,
             title = case when task_step.title <> '' then task_step.title else excluded.title end,
             started_at = coalesce(task_step.started_at, excluded.started_at),
             ended_at = case when excluded.ended_at is not null then coalesce(task_step.ended_at, excluded.ended_at) end,
             updated_at = now()`,
      [
        step.stepId,
        step.rootTaskId,
        step.taskId,
        step.role,
        step.tool,
        step.label,
        step.replaySafe,
        step.status,
        (step.argsPreview ?? "").slice(0, 400),
        (step.detail ?? "").slice(0, 1200),
        (step.error ?? "").slice(0, 1200),
        step.childTaskId ?? "",
        step.title ?? "",
        step.startedAt ?? null,
        step.endedAt ?? null,
      ],
    );
  }

  async listSteps(rootTaskId: string): Promise<TaskStep[]> {
    const { rows } = await this.pool.query(
      // Steps from before the two times were kept have only when they were first and last heard of.
      `select step_id, root_task_id, task_id, role, tool, label, replay_safe, status, args_preview, detail, error, child_task_id, title, created_at,
              coalesce(started_at, case when status <> 'queued' then created_at end) as started_at,
              coalesce(ended_at, case when status in ('done', 'failed', 'cancelled') then updated_at end) as ended_at
       from task_step where root_task_id = $1 order by created_at`,
      [rootTaskId],
    );
    return rows.map((r) => ({
      stepId: r.step_id,
      rootTaskId: r.root_task_id,
      taskId: r.task_id,
      role: r.role,
      tool: r.tool,
      label: r.label,
      replaySafe: Boolean(r.replay_safe),
      status: r.status,
      ...(r.args_preview ? { argsPreview: String(r.args_preview) } : {}),
      ...(r.detail ? { detail: String(r.detail) } : {}),
      ...(r.error ? { error: String(r.error) } : {}),
      ...(r.child_task_id ? { childTaskId: String(r.child_task_id) } : {}),
      ...(r.title ? { title: String(r.title) } : {}),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      ...(r.started_at ? { startedAt: new Date(r.started_at).toISOString() } : {}),
      ...(r.ended_at ? { endedAt: new Date(r.ended_at).toISOString() } : {}),
    }));
  }

  async activity(rootTaskIds: string[]): Promise<Record<string, RunActivity>> {
    const { rows } = await this.pool.query(
      `select r.id, coalesce(l.expires_at > now(), false) as held, n.steps, s.updated_at, s.tool, s.status
       from unnest($1::text[]) as r (id)
       left join harness_lease l on l.root_task_id = r.id
       left join lateral (select count(*)::int as steps from task_step where root_task_id = r.id) n on true
       left join lateral (select updated_at, tool, status from task_step
                          where root_task_id = r.id order by updated_at desc, created_at desc limit 1) s on true`,
      [rootTaskIds],
    );
    return Object.fromEntries(
      rows.map((r) => [
        r.id,
        {
          held: r.held,
          steps: r.steps,
          ...(r.updated_at ? { lastStepAt: new Date(r.updated_at).toISOString(), tool: r.tool, toolStatus: r.status } : {}),
        },
      ]),
    );
  }

  async addSteer(steer: NewSteer): Promise<TaskSteer> {
    const mode = steer.mode === "follow_up" ? "follow_up" : "steer";
    const { rows } = await this.pool.query(
      "insert into task_steer (steer_id, root_task_id, author, text, mode, applied) values ($1, $2, $3, $4, $5, $6) returning created_at",
      [steer.steerId, steer.rootTaskId, steer.author, steer.text, mode, steer.applied === true],
    );
    return {
      ...steer,
      mode,
      applied: steer.applied === true,
      createdAt: rows[0].created_at instanceof Date ? rows[0].created_at.toISOString() : String(rows[0].created_at),
    };
  }

  async pendingSteers(rootTaskId: string): Promise<TaskSteer[]> {
    const { rows } = await this.pool.query(
      "select steer_id, root_task_id, author, text, mode, applied, created_at from task_steer where root_task_id = $1 and not applied order by created_at",
      [rootTaskId],
    );
    return rows.map((r) => ({
      steerId: r.steer_id,
      rootTaskId: r.root_task_id,
      author: r.author,
      text: r.text,
      mode: r.mode === "follow_up" ? "follow_up" : "steer",
      applied: false,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    }));
  }

  async markSteerApplied(steerId: string): Promise<void> {
    await this.pool.query("update task_steer set applied = true where steer_id = $1", [steerId]);
  }

  async listSteers(rootTaskId: string): Promise<TaskSteer[]> {
    const { rows } = await this.pool.query(
      "select steer_id, root_task_id, author, text, mode, applied, created_at from task_steer where root_task_id = $1 order by created_at",
      [rootTaskId],
    );
    return rows.map((r) => ({
      steerId: r.steer_id,
      rootTaskId: r.root_task_id,
      author: r.author,
      text: r.text,
      mode: r.mode === "follow_up" ? "follow_up" : "steer",
      applied: Boolean(r.applied),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    }));
  }

  /** What `toolUsage` reads of every step since then. */
  async stepsSince(since: Date): Promise<Pick<TaskStep, "rootTaskId" | "taskId" | "role" | "tool" | "status" | "argsPreview" | "detail">[]> {
    const { rows } = await this.pool.query(
      // Of what was said to a tool, only searches are needed.
      `select root_task_id, task_id, role, tool, status,
              case when tool = 'tool_search' then args_preview end as args_preview, case when tool = 'tool_search' then detail end as detail
         from task_step where created_at >= $1 order by created_at`,
      [since],
    );
    return rows.map((r) => ({
      rootTaskId: r.root_task_id, taskId: r.task_id, role: r.role, tool: r.tool, status: r.status, argsPreview: r.args_preview ?? undefined, detail: r.detail ?? undefined,
    }));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** For tests and single-process runs. */
export class MemoryState implements LeaseStore, ParkStore, StepStore, SteerStore {
  private readonly leases = new Map<string, { holder: string; token: number; expiresAt: number }>();
  readonly parks = new Map<string, { workflowId: string; piTaskId: string }[]>();
  private readonly callWakes = new Map<string, CallWake[]>();
  readonly steps = new Map<string, TaskStep & { updatedAt?: string }>();
  readonly steers = new Map<string, TaskSteer>();

  async acquire(rootTaskId: string, holder: string): Promise<Lease> {
    const now = Date.now();
    const cur = this.leases.get(rootTaskId);
    if (cur && cur.expiresAt > now && cur.holder !== holder) throw new LeaseHeld(`task ${rootTaskId} is running elsewhere`);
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
    if (!list.some((w) => w.kind === wake.kind && w.key === wake.key && w.piTaskId === wake.piTaskId)) list.push(wake);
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
      // What a step was waiting for says nothing once it goes on.
      detail:
        step.detail ||
        ((prev?.status === "waiting" || prev?.status === "queued") && step.status !== prev.status ? undefined : prev?.detail),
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
        const last = steps.reduce<(typeof steps)[number] | undefined>((a, s) => (a && at(a) > at(s) ? a : s), undefined);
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

/**
 * Pi Durable storage allows one writer and has no cross-process lock. The lease makes the writer unique; this wrapper
 * makes a writer that lost its lease (a paused or partitioned worker) stop before its next commit, which fails its
 * Harness instead of corrupting the task's history.
 */
export function fenced<S extends Storage>(storage: S, lease: Lease): S {
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === "commit") {
        return (...args: Parameters<Storage["commit"]>) => {
          lease.assertValid();
          return target.commit(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
