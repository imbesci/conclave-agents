import type { AgentDefinition } from "@conclave/agent-defs";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type ToolExecutionApi,
  type AgentState,
  type ModelRef,
  type ToolRegistration,
  type ConversationId,
  configure,
} from "@earendil-works/pi-durable";
import { type PoolModel, resolveEffort, turnsFor } from "../../delegation/effort.ts";
import type { ThinkingLevel } from "../../models/thinking.ts";
import type { Deps } from "../dependencies.ts";
import { clipLog } from "../steps/summaries.ts";
import { type ConclaveTaskDoc, ConclaveTask, ConclaveSeen, addSeen } from "../task-documents.ts";
import { type DelegateArgs, type DelegateCheckpoint, SUBAGENT, type DelegateProgress } from "./types.ts";

export function chooseChildModel({
  deps,
  pool,
  args,
  api,
  followUp,
  notes,
  lead,
  previous,
}: {
  deps: Deps;
  pool: PoolModel[];
  args: DelegateArgs;
  api: ToolExecutionApi<JsonValue, DelegateCheckpoint>;
  followUp: string | undefined;
  notes: string[];
  lead: Readonly<AgentState> | undefined;
  previous: Readonly<AgentState> | undefined;
}): { childModel: ModelRef | undefined; childThinking: ThinkingLevel | undefined } {
  let childModel: ModelRef | undefined;
  const wantedModel = args.model?.trim();
  if (wantedModel) {
    const found = pool.find((m) => m.id === wantedModel);
    const enabled = found && (deps.isEnabledModel?.(wantedModel) ?? true);
    if (enabled && api.models.getModel(found.provider, found.id)) {
      childModel = { provider: found.provider, modelId: found.id };
    } else {
      notes.push(
        `model ${clipLog(wantedModel, 100)} is not available, so ${followUp ? "the subagent kept its own" : "yours was used"}`,
      );
    }
  } else if ((args as { model_tier?: unknown }).model_tier === "fast") {
    childModel = deps.modelForTier?.("specialist");
  }
  const usedModel = childModel ?? previous?.model ?? lead?.model;
  const modelInfo = usedModel && api.models.getModel(usedModel.provider, usedModel.modelId);
  let childThinking: ThinkingLevel | undefined;
  if (args.effort && modelInfo) {
    childThinking = resolveEffort(modelInfo, args.effort, deps.requestedThinking);
    if (childThinking !== args.effort)
      notes.push(`effort ${args.effort} was not possible, so ${childThinking} was used`);
  } else if (usedModel && (childModel || !followUp)) {
    childThinking = deps.thinkingLevelForRole?.(SUBAGENT, usedModel);
  }
  return { childModel, childThinking };
}
export async function openChildConversation({
  deps,
  search,
  args,
  api,
  context,
  parent,
  delegateId,
  progress,
  title,
  argsPreview,
  deliverables,
  before,
  def,
  earlier,
  previous,
  childModel,
  childThinking,
  childTools,
  loadedTools,
  searches,
}: {
  deps: Deps;
  search: ToolRegistration;
  args: DelegateArgs;
  api: ToolExecutionApi<JsonValue, DelegateCheckpoint>;
  context: Context;
  parent: Readonly<ConclaveTaskDoc>;
  delegateId: string;
  progress: DelegateProgress;
  title: string;
  argsPreview: string;
  deliverables: string[];
  before: { conversationId: string; delegateId: string; withheld?: boolean } | undefined;
  def: AgentDefinition;
  earlier: ConversationId | undefined;
  previous: Readonly<AgentState> | undefined;
  childModel: ModelRef | undefined;
  childThinking: ThinkingLevel | undefined;
  childTools: ToolRegistration[];
  loadedTools: ToolRegistration[];
  searches: boolean | undefined;
}) {
  const conversationId = await api.commit(async (tx) => {
    const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
    if (existing !== undefined) return existing.id;
    const ownership = { kind: "task", taskId: api.taskId } as const;
    const at = earlier && (await tx.latestEntryId(earlier));
    const created =
      earlier && at !== undefined
        ? await tx.forkConversation(earlier, at, { ownership })
        : await tx.createConversation({ ownership });
    Object.assign(await tx.doc(ConclaveTask, created.id), {
      ...parent,
      taskId: progress.childTaskId,
      rootTaskId: parent.rootTaskId || parent.taskId,
      role: SUBAGENT,
      parentTaskId: parent.taskId,
      delegateTaskId: delegateId,
      title,
      brief: argsPreview,
      startedAt: progress.startedAt,
      ...(deliverables.length ? { deliverables } : {}),
    });
    const size = turnsFor(args.size, def.maxTurns, deps.maxSubagentTurns);
    if (earlier) {
      const seen = await tx.doc(ConclaveSeen, earlier);
      await addSeen(tx, created.id, {
        labelIds: seen.labelIds,
        ...(before!.withheld ? { artifacts: seen.artifacts, files: seen.files } : {}),
      });
      await configure(tx, created.id, {
        ...(childModel ? { model: childModel } : {}),
        ...(childThinking ? { thinkingLevel: childThinking } : {}),
        ...(loadedTools.length && !Array.isArray(previous?.modelTools)
          ? { modelTools: { add: loadedTools } }
          : {}),
        maxTurns: size,
      });
      return created.id;
    }
    const childInstructions = (
      deps.instructionsForRole ? deps.instructionsForRole(SUBAGENT) : def.instructions
    ).trim();
    await configure(tx, created.id, {
      ...(childModel ? { model: childModel } : {}),
      ...(childThinking ? { thinkingLevel: childThinking } : {}),
      tools: searches ? [...childTools, search] : childTools,
      ...(deps.deferTools ? { modelTools: searches ? { add: loadedTools } : childTools } : {}),
      ...(childInstructions ? { instructions: childInstructions } : {}),
      maxTurns: size,
    });
    return created.id;
  }, context);
  return conversationId;
}
