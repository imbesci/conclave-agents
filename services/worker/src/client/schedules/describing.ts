import type { Client } from "@temporalio/client";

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
export function parseNoteMeta(note?: string): {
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
export function formatScheduleStatus(
  scheduleId: string,
  desc: Awaited<ReturnType<ReturnType<Client["schedule"]["getHandle"]>["describe"]>>,
  extra?: Partial<ScheduleStatus>,
): ScheduleStatus {
  const next = desc.info.nextActionTimes[0];
  const recent = desc.info.recentActions.at(-1);
  const lastAt = recent?.takenAt ?? recent?.scheduledAt;
  const actionArgs = (desc.action as { args?: [{ playbookId?: string }] } | undefined)?.args?.[0];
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
