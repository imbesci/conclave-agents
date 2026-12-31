import {
  type ParkStore,
  type CallWake,
  type CoreClient,
  startSpan,
  suppressTracing,
  piTaskOf,
} from "@conclave/harness";
import { decide, answered } from "@conclave/worker";
import type { Client } from "@temporalio/client";
import { log } from "./launching.ts";

async function leaveWake(parks: ParkStore, workflowId: string, wake: CallWake): Promise<void> {
  await parks.addWake(workflowId, wake).catch((err) =>
    log.warn("could not leave a wake for a run at work", {
      event: "launcher.leave_wake_failed",
      fields: { workflow_id: workflowId, kind: wake.kind },
      error: err,
    }),
  );
}

export async function routeDecision(
  core: CoreClient,
  temporal: Client,
  parks: ParkStore,
  approvalId: string,
): Promise<string[] | "pending"> {
  const approval = await core.getApproval(approvalId);
  if (approval.status === "pending") return "pending";
  const parentCarrier = approval.traceparent ? { traceparent: approval.traceparent } : undefined;
  return startSpan(
    "launcher.route_decision",
    {
      parentCarrier,
      domain: { approval_id: approvalId, task_id: approval.task_id },
      attributes: { "conclave.approval_id": approvalId, "conclave.task_id": approval.task_id },
    },
    async () => {
      const parked = await parks.lookupAll(approvalId);
      await Promise.all(
        parked.map(async ({ workflowId, piTaskId }) => {
          await leaveWake(parks, workflowId, {
            kind: "approval",
            key: approvalId,
            piTaskId,
            status: approval.status,
          });
          await decide(temporal, workflowId, { approvalId, piTaskId, status: approval.status });
        }),
      );
      return parked.map((p) => p.workflowId);
    },
  );
}

export async function wakeOnce(core: CoreClient, temporal: Client, parks: ParkStore): Promise<number> {
  const ids = await suppressTracing(() => core.claimApprovalWakes());
  if (!ids.length) return 0;
  const counts = await Promise.all(
    ids.map(async (id) => {
      try {
        const told = await routeDecision(core, temporal, parks, id);
        if (told === "pending" || !told.length) return 0;
        await core.approvalWakeDone(id);
        return 1;
      } catch (err) {
        log.warn(`could not wake the run waiting on ${id}`, {
          event: "launcher.wake_approval_failed",
          fields: { approval_id: id },
          error: err,
        });
        return 0;
      }
    }),
  );
  return counts.reduce<number>((sum, n) => sum + n, 0);
}

export async function wakeAnswered(core: CoreClient, temporal: Client, parks: ParkStore): Promise<number> {
  const wakes = await suppressTracing(() => core.claimQuestionWakes());
  if (!wakes.length) return 0;
  const counts = await Promise.all(
    wakes.map(async (w) => {
      const parentCarrier = w.traceparent ? { traceparent: w.traceparent } : undefined;
      try {
        await startSpan(
          "launcher.wake_answered",
          {
            parentCarrier,
            domain: { question_id: w.question_id, task_id: w.task_id, workflow_id: w.workflow_id },
            attributes: { "conclave.question_id": w.question_id, "conclave.task_id": w.task_id },
          },
          async () => {
            const piTaskId = piTaskOf(w.call_id);
            await leaveWake(parks, w.workflow_id, {
              kind: "question",
              key: w.question_id,
              piTaskId,
              status: "settled",
            });
            await answered(temporal, w.workflow_id, { questionId: w.question_id, piTaskId });
            await core.questionWakeDone(w.question_id);
          },
        );
        return 1;
      } catch (err) {
        log.warn(`could not wake the run that asked ${w.question_id}`, {
          event: "launcher.wake_question_failed",
          fields: { question_id: w.question_id, task_id: w.task_id },
          error: err,
        });
        return 0;
      }
    }),
  );
  return counts.reduce<number>((sum, n) => sum + n, 0);
}
