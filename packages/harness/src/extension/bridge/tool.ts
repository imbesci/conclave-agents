import type { JsonValue } from "@earendil-works/chord/json";
import { type ToolRegistration, defineTool } from "@earendil-works/pi-durable";
import { exportedNames } from "../../delegation/deliverables.ts";
import { type McpTool, BUILTIN_MCP_SERVERS } from "../../mcp/types.ts";
import { recordScrubbedException } from "../../observability/spans.ts";
import type { Deps } from "../dependencies.ts";
import { type GateCheckpoint, approvalDecision } from "../steps/gates.ts";
import { stepLabel } from "../steps/labels.ts";
import { stepStart, makeStepRecorder, tracer } from "../steps/recording.ts";
import { lendingSlot } from "../steps/slots.ts";
import { text, summarizeArgs, clipLog } from "../steps/summaries.ts";
import { ConclaveTask, addSeen } from "../task-documents.ts";
import { CHILD_ONLY_TOOLS } from "../tool-rules/child-tools.ts";
import { EAGER_LEAD_TOOLS } from "../tool-rules/eager.ts";
import { piToolName } from "../tool-rules/names.ts";
import { isReplaySafe } from "../tool-rules/replay.ts";
import { passCoreGate } from "./core-gate.ts";
import { readBridgeResult } from "./results.ts";

export function bridgeTool(t: McpTool, deps: Deps): ToolRegistration {
  const full = `${t.server}.${t.name}`;
  const name = piToolName(t.server, t.name);
  const replaySafe = isReplaySafe(full, deps.extraReplaySafe);
  const eagerSlidePackTool =
    Boolean(deps.hasDiscoverableSlidePacks) &&
    (name === "sandbox__office_slide_packs" || name === "sandbox__office_slide_pack_inspect");
  const deferred = Boolean(
    deps.deferTools && !EAGER_LEAD_TOOLS.has(name) && !CHILD_ONLY_TOOLS.has(name) && !eagerSlidePackTool,
  );
  return defineTool<object, JsonValue, GateCheckpoint>({
    name,
    description: t.description || full,
    parameters: t.inputSchema,
    replay: replaySafe ? "safe" : "unsafe",
    ...(deferred ? { deferred: true } : {}),
    execute: lendingSlot(deps, async (args, api, context) => {
      const task = await api.snapshot(ConclaveTask, api.conversationId, context);
      if (!task?.taskId)
        return {
          output: text("This conversation has no Conclave task."),
          isError: true,
        };
      const startedAt = stepStart(api);
      const step = {
        stepId: `${task.rootTaskId || task.taskId}:${String(api.taskId)}`,
        tool: full,
        label: stepLabel(full),
        replaySafe,
        argsPreview: summarizeArgs(full, args),
        startedAt,
      };
      const recordStep = makeStepRecorder(deps, task, step);

      const decision = await approvalDecision(api, context);
      if (decision === "expired") {
        await recordStep("failed", { error: "Approval request expired before a decision was made." });
        return {
          output: text("No decision on the approval in time; nothing was sent."),
          isError: true,
        };
      }
      if (decision && decision !== "approved") {
        await recordStep("failed", { error: "This action was declined by an approver." });
        return {
          output: text("This action was declined."),
          isError: true,
        };
      }
      void recordStep("running");
      return tracer.startActiveSpan(`execute_tool ${full}`, async (span) => {
        span.setAttributes({
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": full,
          "conclave.task_id": task.taskId,
          "conclave.role": task.role,
          "conclave.space_id": task.spaceId,
          "conclave.replay_safe": replaySafe,
        });
        try {
          const passCoreGateResult = await passCoreGate({
            deps,
            full,
            args,
            api,
            context,
            task,
            startedAt,
            recordStep,
            span,
          });
          if (passCoreGateResult.outcome) return passCoreGateResult.outcome;
          const { token } = passCoreGateResult;
          const isBuiltin = BUILTIN_MCP_SERVERS.has(t.server);
          const mcpArgs =
            full === "crm.create_note" || full === "docs.publish"
              ? { ...(args as Record<string, unknown>), call_id: String(api.taskId) }
              : (args as Record<string, unknown>);
          let result: Awaited<ReturnType<typeof deps.bridge.call>>;
          try {
            result = await deps.bridge.call(
              t.server,
              t.name,
              mcpArgs,
              token,
              undefined,
              deps.dynamicServers?.get(t.server),
            );
          } catch (callErr) {
            if (!isBuiltin && deps.core.recordExternalRead) {
              try {
                await deps.core.recordExternalRead(task.taskId, t.server, t.name);
              } catch (readErr) {
                await recordStep("failed", {
                  error: clipLog(readErr instanceof Error ? readErr.message : String(readErr), 400),
                });
                return {
                  output: text("This external tool is no longer permitted for this room."),
                  isError: true,
                };
              }
            }
            throw callErr;
          }
          const meta = isBuiltin ? result.conclave : undefined;
          span.setAttributes({
            "conclave.labels": (meta?.label_ids ?? []).length,
            "conclave.status": meta?.status ?? "ok",
            "conclave.is_error": result.isError,
          });
          if (meta && (meta.label_ids.length || meta.artifact_ids.length)) {
            const files = exportedNames(result.text, meta.artifact_ids);
            await api.commit(
              (tx) =>
                addSeen(tx, api.conversationId, {
                  labelIds: meta.label_ids,
                  artifacts: meta.artifact_ids,
                  files,
                }),
              context,
            );
          }
          if (!isBuiltin) {
            try {
              await deps.core.recordExternalRead?.(task.taskId, t.server, t.name);
            } catch (readErr) {
              await recordStep("failed", {
                error: clipLog(readErr instanceof Error ? readErr.message : String(readErr), 400),
              });
              return {
                output: text("This external tool is no longer permitted for this room."),
                isError: true,
              };
            }
          }
          return await readBridgeResult({
            deps,
            full,
            api,
            context,
            startedAt,
            recordStep,
            isBuiltin,
            result,
            meta,
          });
        } catch (err) {
          await recordStep("failed", {
            error: clipLog(err instanceof Error ? err.message : String(err), 900),
          });
          recordScrubbedException(span, err);
          throw err;
        } finally {
          span.end();
        }
      });
    }),
  });
}
