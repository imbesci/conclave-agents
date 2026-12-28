/**
 * Brings Temporal's playbook schedules in line with core every few minutes, so a change made while Temporal or this
 * service was away takes effect without a restart. One replica at a time looks; one that finds nothing changed only reads.
 */
import type { Client } from "@temporalio/client";
import type { CoreClient, PgState } from "@conclave/harness";
import { reconcilePlaybookSchedules } from "@conclave/worker";

const EVERY_MS = 5 * 60_000;

export function runScheduleSync(core: CoreClient, temporal: Client, state: Pick<PgState, "withAdvisoryLock">): () => void {
  let stopped = false;
  void (async () => {
    while (!stopped) {
      try {
        const synced = await state.withAdvisoryLock("conclave_agents_reconcile_schedules", () =>
          reconcilePlaybookSchedules(temporal, core, { onlyChanged: true }),
        );
        if (synced.length) console.log("playbook schedules brought up to date:", synced.map((s) => s.schedule_id));
      } catch (err) {
        console.warn("could not check the playbook schedules:", err instanceof Error ? err.message : err);
      }
      await new Promise((r) => setTimeout(r, EVERY_MS));
    }
  })();
  return () => {
    stopped = true;
  };
}
