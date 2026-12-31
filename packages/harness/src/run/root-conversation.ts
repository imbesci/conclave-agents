import type { Context } from "@earendil-works/chord/context";
import { Harness, ROOT_CONVERSATION_ID, type Conversation, type ModelRef } from "@earendil-works/pi-durable";
import type { RuntimeConfigSnapshot } from "../core/settings.ts";
import type { TaskRecord } from "../core/records/tasks.ts";
import { SUBMIT_RESULT } from "../extension/platform-tools/submit-result.ts";
import type { RunInput, RunOutcome } from "./types.ts";
import { type AgentDefinition, modeInstructions } from "@conclave/agent-defs";
import { ConclaveTask } from "../extension/task-documents.ts";
import { forRun } from "../extension/tool-rules/child-tools.ts";
import type { ConclaveExtension } from "../extension/types.ts";
import type { ThinkingLevel } from "../models/thinking.ts";
import type { ModelChoice } from "./state.ts";

export async function submitPrompt({
  input,
  context,
  task,
  resultSchema,
  root,
}: {
  input: RunInput;
  context: Context;
  task: TaskRecord;
  resultSchema: Record<string, unknown> | undefined;
  root: Conversation;
}) {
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
export async function openRootConversation({
  input,
  context,
  task,
  isWorkflow,
  def,
  rtCfg,
  choice,
  resolveThinkingLevelForRole,
  precheckedRootModel,
  useDeferredDiscovery,
  resolveInstructionsForRole,
  conclave,
  harness,
}: {
  input: RunInput;
  context: Context;
  task: TaskRecord;
  isWorkflow: boolean;
  def: AgentDefinition;
  rtCfg: RuntimeConfigSnapshot | undefined;
  choice: ModelChoice;
  resolveThinkingLevelForRole: (role: string, ref: ModelRef) => ThinkingLevel | undefined;
  precheckedRootModel: ModelRef;
  useDeferredDiscovery: boolean;
  resolveInstructionsForRole: (role: string) => string;
  conclave: ConclaveExtension;
  harness: Harness;
}) {
  const rootModel = precheckedRootModel;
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
  return { rootModel, root };
}
