import { ROOT_CONVERSATION_ID, type ModelRef } from "@earendil-works/pi-durable";
import { SUBMIT_RESULT } from "../extension/platform-tools/submit-result.ts";
import type { RunOutcome } from "./types.ts";
import { modeInstructions } from "@conclave/agent-defs";
import { ConclaveTask } from "../extension/task-documents.ts";
import { forRun } from "../extension/tool-rules/child-tools.ts";
import type { ConclaveExtension } from "../extension/types.ts";
import type { ThinkingLevel } from "../models/thinking.ts";
import type { ModelChoice, OpenRun, RunConversation } from "./state.ts";

export async function submitPrompt({ input, context, task, resultSchema, root }: RunConversation) {
  const submission = await root.submit(
    {
      type: "input",
      content: resultSchema
        ? `${input.prompt}\n\nWhen you are finished, call ${SUBMIT_RESULT} exactly once with your answer.`
        : input.prompt,
      requestId: `conclave:${task.task_id}`,
    },
    context,
  );
  return submission;
}
export type RootSetup = {
  choice: ModelChoice;
  conclave: ConclaveExtension;
  resolveThinkingLevelForRole: (role: string, ref: ModelRef) => ThinkingLevel | undefined;
  resolveInstructionsForRole: (role: string) => string;
  useDeferredDiscovery: boolean;
};

export async function openRootConversation(
  { input, context, task, isWorkflow, def, rtCfg, precheckedRootModel: rootModel, harness }: OpenRun,
  {
    choice,
    conclave,
    resolveThinkingLevelForRole,
    resolveInstructionsForRole,
    useDeferredDiscovery,
  }: RootSetup,
) {
  const rootThinking = resolveThinkingLevelForRole(def.role, rootModel);
  const rootInstructions = [
    resolveInstructionsForRole(def.role).trim(),
    isWorkflow && task.workflow_instructions?.trim() ? task.workflow_instructions.trim() : "",
    modeInstructions(input.mode, rtCfg?.system_prompts),
  ]
    .filter(Boolean)
    .join("\n\n");
  const roleTools = forRun(conclave.toolsFor(def.role, task.scope), task.parent_task_id ? "child" : "root");
  const hasDeferred = useDeferredDiscovery && roleTools.some((t) => t.deferred === true);
  if (choice.invalidModelReason && !(await harness.conversation(ROOT_CONVERSATION_ID, context))) {
    return { outcome: { kind: "failed", reason: choice.invalidModelReason } satisfies RunOutcome };
  }
  const root = await harness.root(context, {
    agent: {
      model: rootModel,
      ...(rootThinking ? { thinkingLevel: rootThinking } : {}),
      tools: [
        ...roleTools,
        ...(hasDeferred ? [conclave.search] : []),
        ...(conclave.submitResult ? [conclave.submitResult] : []),
        ...(conclave.ask ? [conclave.ask] : []),
      ],
      ...(rootInstructions ? { instructions: rootInstructions } : {}),
      maxTurns: def.maxTurns,
    },
    init: async (tx, id) => {
      Object.assign(await tx.doc(ConclaveTask, id), {
        taskId: task.task_id,
        rootTaskId: task.root_task_id,
        role: def.role,
        spaceId: task.space_id,
        requestedBy: task.requested_by,
      });
    },
  });
  return { root };
}
