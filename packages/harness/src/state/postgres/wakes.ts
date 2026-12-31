import type { CallWake } from "../types.ts";
import { PgLeases } from "./leases.ts";

export class PgWakes extends PgLeases {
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
}
