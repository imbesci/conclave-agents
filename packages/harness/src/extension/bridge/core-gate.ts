import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { type Span } from "@opentelemetry/api";
import { type CoreClient } from "../../core/client/client.ts";
import { CoreHttpError, BrokerUnavailable, MintDenied } from "../../core/errors.ts";
import type { Deps } from "../dependencies.ts";
import {
  type GateCheckpoint,
  type StepStatus,
  WAITING_FOR_APPROVAL,
  APPROVAL_WAIT_MS,
} from "../steps/gates.ts";
import { type StepLogInfo, text, clipLog } from "../steps/summaries.ts";
import { type ConclaveTaskDoc, ApprovalDecided } from "../task-documents.ts";
import { SERVER_GATED_TOOLS } from "../tool-rules/replay.ts";

type AskForApprovalOptions = {
  deps: Deps;
  full: string;
  args: unknown;
  api: ToolExecutionApi<JsonValue, GateCheckpoint>;
  context: Context;
  task: Readonly<ConclaveTaskDoc>;
  startedAt: string;
  recordStep: (status: StepStatus, info?: StepLogInfo) => Promise<void>;
};

async function askForApproval({
  deps,
  full,
  args,
  api,
  context,
  task,
  startedAt,
  recordStep,
}: AskForApprovalOptions) {
  let approvedId: string | undefined = api.checkpoint?.approvalId;
  if (!SERVER_GATED_TOOLS.has(full)) {
    let gate: Awaited<ReturnType<CoreClient["checkToolApproval"]>>;
    try {
      gate = await deps.core.checkToolApproval(
        task.taskId,
        full,
        args as Record<string, unknown>,
        full.startsWith("actions.") ? undefined : String(api.taskId),
      );
    } catch (err) {
      if (err instanceof CoreHttpError && err.status === 409) {
        deps.onTaskStopped?.();
        await recordStep("failed", { error: "Task was stopped before tool execution." });
        return {
          outcome: {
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
        outcome: {
          output: text(`Not available to you: ${reason}`),
          isError: true,
        },
      };
    }
    if (gate.status === "declined") {
      const reason = gate.reason ?? "This action was declined by approval policy.";
      await recordStep("failed", { error: reason });
      return {
        outcome: {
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
        outcome: {
          kind: "sleep" as const,
          signals: [ApprovalDecided.key(gate.approval_id)],
          until: api.now() + APPROVAL_WAIT_MS,
          checkpoint: { startedAt, approvalId: gate.approval_id },
        },
      };
    }
    if (gate.status === "approved" && gate.approval_id) {
      approvedId = gate.approval_id;
    }
  }
  return { approvedId };
}

export async function passCoreGate({
  deps,
  full,
  args,
  api,
  context,
  task,
  startedAt,
  recordStep,
  span,
}: {
  deps: Deps;
  full: string;
  args: unknown;
  api: ToolExecutionApi<JsonValue, GateCheckpoint>;
  context: Context;
  task: Readonly<ConclaveTaskDoc>;
  startedAt: string;
  recordStep: (status: StepStatus, info?: StepLogInfo) => Promise<void>;
  span: Span;
}) {
  const approval = await askForApproval({
    deps,
    full,
    args,
    api,
    context,
    task,
    startedAt,
    recordStep,
  });
  if (approval.outcome) return approval;
  const { approvedId } = approval;
  let token: string;
  try {
    token = await deps.core.mint(
      task.taskId,
      full,
      approvedId,
      approvedId && !full.startsWith("actions.") ? String(api.taskId) : undefined,
      approvedId ? (args as Record<string, unknown>) : undefined,
    );
  } catch (err) {
    if (err instanceof BrokerUnavailable) {
      await recordStep("failed", { error: "Could not be reached" });
      return {
        outcome: {
          output: text(
            "This tool could not be reached just now. Nothing was done. Try it again, and say so in the answer if it stays away.",
          ),
          isError: true,
        },
      };
    }
    if (!(err instanceof MintDenied)) throw err;
    if (err.stopped) deps.onTaskStopped?.();
    span.setAttributes({
      "conclave.token": "denied",
      "conclave.reason": err.reason,
    });
    await recordStep("failed", { error: clipLog(err.reason, 400) });
    return {
      outcome: {
        output: text(
          err.stopped ? "This task was stopped; finish now." : `Not available to you: ${err.reason}`,
        ),
        isError: true,
        control: err.stopped ? { terminate: true } : undefined,
      },
    };
  }
  return { token };
}
