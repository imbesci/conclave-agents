import type { SupervisedWork, LaunchSpec, PlaybookRecord, PlaybookTriggerResult } from "../records/tasks.ts";
import { CoreSettingsCalls } from "./settings.ts";

export class CoreLaunchCalls extends CoreSettingsCalls {
  supervised(): Promise<SupervisedWork[]> {
    return this.ok("GET", "/v1/supervised");
  }

  tend(kind: string, id: string): Promise<{ again_in: number | null }> {
    return this.ok("POST", `/v1/supervised/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/tend`, {});
  }

  claimLaunches(limit: number, queued = true): Promise<LaunchSpec[]> {
    return this.ok("POST", "/v1/launches/claim", { limit, queued });
  }

  launchStarted(launchId: string): Promise<unknown> {
    return this.ok("POST", `/v1/launches/${launchId}/started`, {});
  }

  launchFailed(launchId: string, error: string, refused = false): Promise<unknown> {
    return this.ok("POST", `/v1/launches/${launchId}/failed`, { error, refused });
  }

  claimApprovalWakes(): Promise<string[]> {
    return this.ok("POST", "/v1/approval-wakes/claim", {});
  }

  approvalWakeDone(approvalId: string): Promise<unknown> {
    return this.ok("POST", `/v1/approval-wakes/${approvalId}/done`, {});
  }

  async tasksAtWork(after: string, limit: number): Promise<string[]> {
    return (await this.ok<{ task_ids: string[] }>("POST", "/v1/tasks/at-work", { after, limit })).task_ids;
  }

  async endLostTasks(taskIds: string[]): Promise<string[]> {
    return (await this.ok<{ ended: string[] }>("POST", "/v1/tasks/lost", { task_ids: taskIds })).ended;
  }

  async stoppedTasks(taskIds: string[]): Promise<Record<string, number>> {
    return (
      await this.ok<{ stopped: Record<string, number> }>("POST", "/v1/tasks/stopped", { task_ids: taskIds })
    ).stopped;
  }

  listPlaybooks(): Promise<PlaybookRecord[]> {
    return this.ok("GET", "/v1/playbooks");
  }

  triggerPlaybook(
    playbookId: string,
    opts: {
      triggerKind?: "scheduled" | "manual";
      triggeredBy?: string;
      spaceId?: string;
      input?: string;
      idempotencyKey?: string;
    } = {},
  ): Promise<PlaybookTriggerResult> {
    return this.ok("POST", `/v1/playbooks/${playbookId}/trigger`, {
      trigger_kind: opts.triggerKind ?? "scheduled",
      triggered_by: opts.triggeredBy,
      space_id: opts.spaceId,
      input: opts.input ?? "",
      ...(opts.idempotencyKey ? { idempotency_key: opts.idempotencyKey } : {}),
    });
  }
}
