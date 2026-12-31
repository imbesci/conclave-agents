import type { NewSteer, TaskSteer } from "../types.ts";
import { PgSteps } from "./steps.ts";

export class PgSteers extends PgSteps {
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
      createdAt:
        rows[0].created_at instanceof Date ? rows[0].created_at.toISOString() : String(rows[0].created_at),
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
}
