import type { TaskId } from "@earendil-works/pi-durable";
import { subagentLimit, startTool, SlotGranted, finishTool, parkSlot } from "../../delegation/slots.ts";
import type { Deps } from "../dependencies.ts";
import { ConclaveTask } from "../task-documents.ts";
import {
  type GatedExecute,
  type StepStatus,
  approvalDecision,
  WAITING_FOR_SLOT,
  WAITING_FOR_APPROVAL,
} from "./gates.ts";
import { recordDelegateStep } from "./recording.ts";
import type { StepLogInfo } from "./summaries.ts";

export function lendingSlot(deps: Deps, execute: GatedExecute): GatedExecute {
  return async (args, api, context) => {
    const task = await api.snapshot(ConclaveTask, api.conversationId, context);
    const delegateId = task?.delegateTaskId;
    if (!delegateId) return execute(args, api, context);
    const max = subagentLimit(deps.maxConcurrentSubagents);
    const me = String(api.taskId);
    const showDelegate = async (status: StepStatus, info?: StepLogInfo) => {
      const call = await api.getTask(Number(delegateId) as TaskId, context).catch(() => undefined);
      const lead =
        call && (await api.snapshot(ConclaveTask, call.conversationId, context).catch(() => undefined));
      if (!lead?.taskId) return;
      await recordDelegateStep(
        deps,
        lead,
        {
          piTaskId: delegateId,
          role: task.role,
          title: task.title,
          childTaskId: task.taskId,
          argsPreview: task.brief,
          startedAt: task.startedAt,
        },
        status,
        info,
      ).saved;
    };

    const approvalId = api.checkpoint?.approvalId;
    const decision = await approvalDecision(api, context);
    const slotAttempt = (api.checkpoint?.slotAttempt ?? 0) + 1;
    const wantedKey = `${approvalId ? `resume:${approvalId}` : "start"}:${slotAttempt}`;
    const signalKey = await api.commit((tx) => startTool(tx, max, delegateId, me, wantedKey), context);
    if (signalKey) {
      await showDelegate("queued", { detail: WAITING_FOR_SLOT });
      return {
        kind: "sleep" as const,
        signals: [SlotGranted.key(signalKey)],
        checkpoint: {
          ...(api.checkpoint?.startedAt ? { startedAt: api.checkpoint.startedAt } : {}),
          ...(approvalId ? { approvalId } : {}),
          ...(decision ? { decision } : {}),
          slotAttempt,
        },
      };
    }
    if (api.checkpoint) await showDelegate("running");

    const giveBack = async () => {
      if (await api.commit((tx) => finishTool(tx, max, delegateId, me), context)) {
        await showDelegate("waiting", { detail: WAITING_FOR_APPROVAL });
      }
    };
    let result: Awaited<ReturnType<GatedExecute>>;
    try {
      result = await execute(args, api, context);
    } catch (err) {
      await giveBack().catch(() => undefined);
      throw err;
    }
    if ("kind" in result && result.kind === "sleep") {
      if (await api.commit((tx) => parkSlot(tx, max, delegateId, me), context)) {
        await showDelegate("waiting", { detail: WAITING_FOR_APPROVAL });
      }
    } else {
      await giveBack();
    }
    return result;
  };
}
