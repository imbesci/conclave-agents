import type { TaskStep, RunActivity } from "../types.ts";
import { PgWakes } from "./wakes.ts";

export class PgSteps extends PgWakes {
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
          ...(r.updated_at
            ? { lastStepAt: new Date(r.updated_at).toISOString(), tool: r.tool, toolStatus: r.status }
            : {}),
        },
      ]),
    );
  }

  async stepsSince(
    since: Date,
  ): Promise<
    Pick<TaskStep, "rootTaskId" | "taskId" | "role" | "tool" | "status" | "argsPreview" | "detail">[]
  > {
    const { rows } = await this.pool.query(
      `select root_task_id, task_id, role, tool, status,
              case when tool = 'tool_search' then args_preview end as args_preview, case when tool = 'tool_search' then detail end as detail
         from task_step where created_at >= $1 order by created_at`,
      [since],
    );
    return rows.map((r) => ({
      rootTaskId: r.root_task_id,
      taskId: r.task_id,
      role: r.role,
      tool: r.tool,
      status: r.status,
      argsPreview: r.args_preview ?? undefined,
      detail: r.detail ?? undefined,
    }));
  }
}
