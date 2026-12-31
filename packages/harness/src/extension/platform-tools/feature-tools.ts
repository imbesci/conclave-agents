import type { JsonValue } from "@earendil-works/chord/json";
import { type ToolExecutionApi, type ToolRegistration, defineTool } from "@earendil-works/pi-durable";
import { withToolApprovalContext } from "../../core/tool-approval-context.ts";
import { exportedNames } from "../../delegation/deliverables.ts";
import { toolsNamedIn } from "../../tool-search/directory.ts";
import type { McpTool } from "../../mcp/types.ts";
import { recordScrubbedException } from "../../observability/spans.ts";
import { withWordsIf } from "../../tools/when-words.ts";
import { type FeatureTool } from "../../tools/types.ts";
import type { Deps } from "../dependencies.ts";
import { checkCoreToolGate } from "../gates/core-gate.ts";
import { handleCore409 } from "../gates/task-stopped.ts";
import type { StepStatus, GateCheckpoint } from "../steps/gates.ts";
import { stepStart, makeStepRecorder, tracer } from "../steps/recording.ts";
import { lendingSlot } from "../steps/slots.ts";
import { text, clipLog, summarizeArgs, type StepLogInfo } from "../steps/summaries.ts";
import { ConclaveTask, addSeen } from "../task-documents.ts";
import { EAGER_LEAD_TOOLS } from "../tool-rules/eager.ts";
import { piToolName } from "../tool-rules/names.ts";
import { NEVER_REPLAY_SAFE_TOOLS } from "../tool-rules/replay.ts";
import type { Context } from "@earendil-works/chord/context";

type FinishFeatureCallOptions = {
  deps: Deps;
  api: ToolExecutionApi<JsonValue, GateCheckpoint>;
  context: Context;
  push: (status: StepStatus, info?: StepLogInfo) => Promise<void>;
  res: { value: JsonValue; detail?: string; labelIds?: number[]; artifactIds?: string[]; names?: string };
};

async function finishFeatureCall({ deps, api, context, push, res }: FinishFeatureCallOptions) {
  if (res.labelIds?.length || res.artifactIds?.length) {
    const files = exportedNames(JSON.stringify({ items: [res.value] }), res.artifactIds ?? []);
    await api.commit(
      (tx) =>
        addSeen(tx, api.conversationId, {
          labelIds: res.labelIds,
          artifacts: res.artifactIds,
          files,
        }),
      context,
    );
  }
  const named = res.names
    ? toolsNamedIn(
        res.names,
        (await api.agent(context)).deferred.map((t) => ({
          name: t.name,
          full: deps.fullNames?.get(t.name) ?? t.name,
        })),
      )
    : [];
  await push("done", res.detail ? { detail: clipLog(res.detail, 200) } : {});
  return {
    output: [
      ...text(JSON.stringify(res.value)),
      ...(named.length
        ? text(`Loaded the tools it names, which you can call from your next step: ${named.join(", ")}`)
        : []),
    ],
    ...(named.length ? { control: { addTools: named } } : {}),
    details: { labels: res.labelIds ?? [], artifacts: res.artifactIds ?? [], status: "ok" },
  };
}

function featureToolCall(spec: FeatureTool, deps: Deps, effectiveReplay: "safe" | "unsafe") {
  return lendingSlot(deps, async (rawArgs, api, context) => {
    const args = rawArgs as Record<string, unknown>;
    const task = await api.snapshot(ConclaveTask, api.conversationId, context);
    if (!task?.taskId) return { output: text("This conversation has no Conclave task."), isError: true };
    const rootId = task.rootTaskId || task.taskId;
    const stepId = `${rootId}:${String(api.taskId)}`;
    const label = clipLog(spec.label(args), 120);
    const argsPreview = spec.logAs
      ? undefined
      : spec.argsPreview
        ? spec.argsPreview(args)
        : summarizeArgs(spec.name, args);
    const startedAt = stepStart(api);
    const step = {
      stepId,
      tool: spec.logAs ?? spec.name,
      label,
      replaySafe: effectiveReplay === "safe",
      argsPreview,
      startedAt,
    };
    const recordStep = makeStepRecorder(deps, task, step);
    const push = (status: StepStatus, info?: StepLogInfo) => {
      const shown = !spec.logAs
        ? info
        : status === "failed"
          ? { error: "This wasn't done." }
          : status === "waiting"
            ? info
            : {};
      return recordStep(status, shown);
    };
    const gateArgs = spec.gateArgs ? spec.gateArgs(args) : args;
    const gated = await checkCoreToolGate(deps, task, spec.name, gateArgs, api, context, push, startedAt);
    if (!gated.proceed) return gated.result;
    void push("running");
    return tracer.startActiveSpan(
      `execute_tool ${spec.name}`,
      {
        attributes: {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": spec.name,
          "conclave.task_id": task.taskId,
          "conclave.root_task_id": rootId,
          "conclave.role": task.role,
          "conclave.space_id": task.spaceId,
          "conclave.replay_safe": effectiveReplay === "safe",
        },
      },
      async (span) => {
        try {
          const res = await withToolApprovalContext(
            { approvalId: gated.approvalId, callId: String(api.taskId) },
            () =>
              spec.run(
                { core: deps.core, task: { ...task, rootTaskId: rootId }, callId: String(api.taskId) },
                args,
              ),
          );
          span.setAttribute("conclave.status", "ok");
          if (res.labelIds?.length) span.setAttribute("conclave.labels", res.labelIds.length);
          return await finishFeatureCall({ deps, api, context, push, res });
        } catch (err) {
          span.setAttribute("conclave.status", "error");
          recordScrubbedException(span, err);
          await push("failed", { error: clipLog(err instanceof Error ? err.message : String(err), 600) });
          return await handleCore409(deps, task.taskId, err);
        } finally {
          span.end();
        }
      },
    );
  });
}

export function featureTool(
  spec: FeatureTool,
  deps: Deps,
  opts?: { forceEager?: boolean },
): ToolRegistration {
  const name = piToolName(...(spec.name.split(".") as [string, string]));
  const effectiveReplay: "safe" | "unsafe" =
    spec.replay === "safe" && !spec.name.startsWith("actions.") && !NEVER_REPLAY_SAFE_TOOLS.has(spec.name)
      ? "safe"
      : "unsafe";
  const eagerCalculatorTool =
    Boolean(deps.hasDiscoverableCalculators) && (name === "scenarios__list" || name === "scenarios__run");
  const eagerDiagramTool = Boolean(deps.eagerDiagramTools) && name.startsWith("diagrams__");
  const deferred =
    !opts?.forceEager &&
    Boolean(deps.deferTools && !EAGER_LEAD_TOOLS.has(name) && !eagerCalculatorTool && !eagerDiagramTool);
  if (spec.descriptionIf) deps.searchedBy?.set(name, spec.description);
  return defineTool<object, JsonValue, GateCheckpoint>({
    name,
    description: withWordsIf(spec.description, spec.descriptionIf, deps.disabledToolPatterns ?? []),
    parameters: spec.parameters as McpTool["inputSchema"],
    replay: effectiveReplay,
    ...(deferred ? { deferred: true } : {}),
    execute: featureToolCall(spec, deps, effectiveReplay),
  });
}
