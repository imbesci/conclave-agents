import { Client, ScheduleOverlapPolicy } from "@temporalio/client";
import { SCHEDULE_PREFIX } from "../ids.ts";
import { type ScheduleStatus, parseNoteMeta } from "./describing.ts";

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

export async function triggerPlaybookSchedule(client: Client, scheduleId: string): Promise<void> {
  await client.schedule.getHandle(scheduleId).trigger(ScheduleOverlapPolicy.SKIP);
}
