import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { type CoreClient } from "../../core/client/client.ts";
import { CoreHttpError } from "../../core/errors.ts";
import type { Deps } from "../dependencies.ts";
import {
  type GateCheckpoint,
  type GatedExecute,
  type StepStatus,
  approvalDecision,
  WAITING_FOR_APPROVAL,
  APPROVAL_WAIT_MS,
} from "../steps/gates.ts";
import { type StepLogInfo, text } from "../steps/summaries.ts";
import { ApprovalDecided } from "../task-documents.ts";

export async function checkCoreToolGate(
  deps: Deps,
  task: { taskId: string; rootTaskId?: string; role: string },
  fullTool: string,
  args: Record<string, unknown>,
  api: ToolExecutionApi<JsonValue, GateCheckpoint>,
  context: Parameters<GatedExecute>[2],
  recordStep: (status: StepStatus, info?: StepLogInfo) => Promise<unknown> | void,
  startedAt: string,
): Promise<
  | { proceed: true; approvalId?: string }
  | {
      proceed: false;
      result:
        | { output: ReturnType<typeof text>; isError: true; control?: { terminate: true } }
        | {
            kind: "sleep";
            signals: ReturnType<typeof ApprovalDecided.key>[];
            until: number;
            checkpoint: GateCheckpoint;
          };
    }
> {
  const decision = await approvalDecision(api, context);
  if (decision === "expired") {
    await recordStep("failed", { error: "Approval request expired before a decision was made." });
    return {
      proceed: false,
      result: {
        output: text("No decision on the approval in time; nothing was run."),
        isError: true,
      },
    };
  }
  if (decision && decision !== "approved") {
    await recordStep("failed", { error: "This action was declined by an approver." });
    return {
      proceed: false,
      result: { output: text("This action was declined."), isError: true },
    };
  }
  let gate: Awaited<ReturnType<CoreClient["checkToolApproval"]>>;
  try {
    gate = await deps.core.checkToolApproval(task.taskId, fullTool, args, String(api.taskId));
  } catch (err) {
    if (err instanceof CoreHttpError && err.status === 409) {
      deps.onTaskStopped?.();
      await recordStep("failed", { error: "Task was stopped before tool execution." });
      return {
        proceed: false,
        result: {
          output: text("This task was stopped; finish now."),
          isError: true,
          control: { terminate: true },
        },
      };
    }
    throw err;
  }
  if (gate.status === "blocked") {
    const reason = gate.reason ?? "blocked by platform policy";
    await recordStep("failed", { error: `Blocked by policy: ${reason}` });
    return {
      proceed: false,
      result: {
        output: text(`Not available to you: ${reason}`),
        isError: true,
      },
    };
  }
  if (gate.status === "declined") {
    const reason = gate.reason ?? "This action was declined by approval policy.";
    await recordStep("failed", { error: reason });
    return {
      proceed: false,
      result: {
        output: text(reason),
        isError: true,
      },
    };
  }
  if (gate.status === "approval_required" && gate.approval_id) {
    await deps.parks.record(gate.approval_id, deps.workflowId, String(api.taskId));
    await api.details({ approval: { id: gate.approval_id, status: "pending" } }, context);
    await recordStep("waiting", { detail: WAITING_FOR_APPROVAL });
    return {
      proceed: false,
      result: {
        kind: "sleep" as const,
        signals: [ApprovalDecided.key(gate.approval_id)],
        until: api.now() + APPROVAL_WAIT_MS,
        checkpoint: { startedAt, approvalId: gate.approval_id },
      },
    };
  }
  return { proceed: true, approvalId: gate.approval_id ?? api.checkpoint?.approvalId };
}
