import type { PlaybookRecord, CoreClient } from "@conclave/harness";
import {
  Client,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  ScheduleAlreadyRunning,
} from "@temporalio/client";
import type { Duration } from "@temporalio/common";
import { scheduledPlaybookTask } from "../../workflows/agent-task.ts";
import { type ScheduledPlaybookInput } from "../../workflows/types.ts";
import { workerClientLog } from "../connection.ts";
import { scheduleIdFor, TASK_QUEUE, SCHEDULE_PREFIX } from "../ids.ts";
import { type ScheduleStatus, parseNoteMeta, formatScheduleStatus } from "./describing.ts";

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
    args: [{ playbookId: pb.playbook_id, triggerKind: "scheduled" }] as [ScheduledPlaybookInput],
  };
  const catchupWindow = (process.env.CONCLAVE_SCHEDULE_CATCHUP_WINDOW ?? "15 minutes") as Duration;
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
      if (opts.isReconcile) {
        const meta = parseNoteMeta(prev.state.note);
        if (meta.version !== undefined && meta.version > pb.version) {
          return prev as unknown as Parameters<typeof handle.update>[0] extends (p: any) => infer R
            ? R
            : never;
        }
        if (
          meta.version === pb.version &&
          meta.updatedAt &&
          pb.updated_at &&
          meta.updatedAt > pb.updated_at
        ) {
          return prev as unknown as Parameters<typeof handle.update>[0] extends (p: any) => infer R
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
  new Set(
    playbooks
      .filter((pb) => (pb.schedule_cron ?? "").trim())
      .map((pb) => scheduleIdFor(pb.division_id, pb.slug)),
  );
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
  try {
    let latestIds: Set<string> | undefined;
    for await (const summary of client.schedule.list()) {
      const sid = summary.scheduleId;
      if (!sid.startsWith(SCHEDULE_PREFIX) && !sid.startsWith("conclave-playbook-")) {
        continue;
      }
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
