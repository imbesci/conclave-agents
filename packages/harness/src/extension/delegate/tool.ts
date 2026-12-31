import { toolMatches, agent } from "@conclave/agent-defs";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type ToolExecutionApi,
  type ToolRegistration,
  defineTool,
  SubmissionSettled,
  AgentDoc,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { ConclaveSubagents } from "../../delegation/subagents.ts";
import { deliverableNames } from "../../delegation/deliverables.ts";
import { releaseSlot, subagentLimit, acquireSlot, SlotGranted } from "../../delegation/slots.ts";
import type { Deps } from "../dependencies.ts";
import { type StepStatus, WAITING_FOR_SLOT } from "../steps/gates.ts";
import { recordDelegateStep } from "../steps/recording.ts";
import { clipLog, type StepLogInfo, text } from "../steps/summaries.ts";
import { ConclaveTask } from "../task-documents.ts";
import { forRun } from "../tool-rules/child-tools.ts";
import { MEMORY_READ, MEMORY_SEARCH, SEED_TOOL } from "../tool-rules/names.ts";
import { chooseChildModel, openChildConversation } from "./child-conversation.ts";
import { reopenSubagent } from "./continuing.ts";
import { finishDelegation } from "./finishing.ts";
import { delegateParameters } from "./parameters.ts";
import { shortTitle, toolPattern, subagentPrompt } from "./prompt.ts";
import { narrowAllowedTools, toolsToPreload } from "./tools.ts";
import {
  type DelegateArgs,
  type DelegateCheckpoint,
  SUBAGENT,
  type DelegateProgress,
  type DelegateChild,
  MAX_EAGER_CHILD_TOOLS,
} from "./types.ts";

function cancelDelegation(deps: Deps, max: number) {
  return async (
    args: DelegateArgs,
    api: ToolExecutionApi<JsonValue, DelegateCheckpoint>,
    context: Context,
  ) => {
    await api.commit((tx) => releaseSlot(tx, max, String(api.taskId)), context);
    const lead = await api.snapshot(ConclaveTask, api.conversationId, context);
    if (!lead?.taskId) return;
    const started = api.checkpoint && "childTaskId" in api.checkpoint ? api.checkpoint : undefined;
    await recordDelegateStep(
      deps,
      lead,
      {
        piTaskId: String(api.taskId),
        role: SUBAGENT,
        title: shortTitle(args.title),
        childTaskId: started?.childTaskId,
        argsPreview: clipLog(args.task, 200),
        startedAt: started?.startedAt,
      },
      "failed",
      { error: "Stopped before it finished." },
    ).saved;
  };
}
export function delegateTool(
  deps: Deps,
  toolsFor: (role: string, scope?: readonly string[]) => ToolRegistration[],
  fullNames: ReadonlyMap<string, string>,
  search: ToolRegistration,
): ToolRegistration {
  const pool = deps.enabledModels?.() ?? [];
  const params = delegateParameters();
  const max = subagentLimit(deps.maxConcurrentSubagents);
  return defineTool<typeof params, JsonValue, DelegateCheckpoint>({
    name: "delegate",
    description:
      "Hand a self-contained piece of work to a subagent and get its answer and exported files back. It has your tools and a Python sandbox of its own, but sees nothing of this conversation. Call this several times in one turn to have pieces worked on in parallel. The result ends with a status: turns used, files exported, deliverables missing, and the subagent's id." +
      (pool.length
        ? `\n\nModels for \`model\`:\n${pool.map((m) => `- ${m.id} (${clipLog(m.name, 80)})${m.note ? `: ${clipLog(m.note, 300)}` : ""}`).join("\n")}`
        : ""),
    parameters: params,
    replay: "safe",
    execute: async (args, api, context) => {
      const parent = await api.snapshot(ConclaveTask, api.conversationId, context);
      const delegateId = String(api.taskId);
      const queued = api.checkpoint && "phase" in api.checkpoint ? api.checkpoint : undefined;
      const started = api.checkpoint && "childTaskId" in api.checkpoint ? api.checkpoint : undefined;
      const progress: DelegateProgress = { childTaskId: started?.childTaskId, startedAt: started?.startedAt };

      const title = shortTitle(args.title);
      const argsPreview = clipLog(args.task, 200);
      const recordStep = (status: StepStatus, info: StepLogInfo = {}) =>
        parent?.taskId
          ? recordDelegateStep(
              deps,
              parent,
              {
                piTaskId: delegateId,
                role: SUBAGENT,
                title,
                childTaskId: progress.childTaskId,
                argsPreview,
                startedAt: progress.startedAt,
              },
              status,
              info,
            )
          : undefined;

      if (started) {
        const settled = await api.readSignal(SubmissionSettled, "answered", context);
        if (settled?.kind === "value") {
          await api.commit((tx) => releaseSlot(tx, max, delegateId), context);
          return finishDelegation({ deps, api, context, delegateId, started, recordStep, settled });
        }
      }
      if (!parent?.taskId)
        return {
          output: text("This conversation has no Conclave task."),
          isError: true,
        };

      const seedPaths = [...new Set((args.seed_paths ?? []).map((p) => p.trim()).filter(Boolean))];
      const named = [...new Set((args.allowed_tools ?? []).map((n) => n.trim()).filter(Boolean))];
      const allowedTools = named.length
        ? [...new Set(named.map((n) => toolPattern(n, fullNames)))]
        : undefined;
      const allows = (tool: string) => !allowedTools || allowedTools.some((p) => toolMatches(p, tool));
      const deliverables = deliverableNames(args.deliverables);
      const followUp = args.continue?.trim() || undefined;
      const notes: string[] = [];

      const refuse = async (error: string, advice: string) => {
        await api.commit((tx) => releaseSlot(tx, max, delegateId), context);
        const step = recordStep("failed", { error });
        await step?.pushed;
        if (progress.childTaskId && !followUp)
          await deps.core.setStatus(progress.childTaskId, "failed").catch(() => undefined);
        await step?.saved;
        return { output: text(`${error} ${advice}`), isError: true };
      };

      let child = await api.memo<DelegateChild>("conclave.delegate.child", context);
      const olderTaskId = child ? undefined : await api.memo<string>("conclave.delegate.task", context);
      progress.childTaskId = child?.taskId ?? olderTaskId;
      const before = followUp
        ? (await api.snapshot(ConclaveSubagents, api.conversationId, context))?.byTask[followUp]
        : undefined;
      if (followUp && !before) {
        return refuse(
          `continue names no finished subagent of yours: ${clipLog(followUp, 100)}.`,
          "Nothing was started. Give the `subagent` id from the status of an earlier `delegate` result, or leave continue out to start a new subagent.",
        );
      }
      if (followUp && named.length)
        notes.push("allowed_tools was ignored: a subagent keeps the tools it started with");
      const decided = await narrowAllowedTools({
        fullNames,
        api,
        context,
        progress,
        seedPaths,
        named,
        allowedTools,
        allows,
        deliverables,
        followUp,
        refuse,
      });
      if (decided !== undefined) return decided;

      const attempt = (queued?.attempt ?? 0) + 1;
      const slotKey = await api.commit(
        (tx) => acquireSlot(tx, max, { taskId: delegateId, signalKey: `slot:${attempt}`, delegateId }),
        context,
      );
      if (slotKey) {
        await recordStep("queued", { detail: WAITING_FOR_SLOT })?.saved;
        return {
          kind: "sleep" as const,
          signals: [SlotGranted.key(slotKey)],
          checkpoint: { phase: "queued" as const, slotKey, attempt },
        };
      }

      try {
        const def = agent(SUBAGENT);
        const reopenSubagentResult = await reopenSubagent({
          deps,
          api,
          context,
          delegateId,
          progress,
          followUp,
          refuse,
          child,
        });
        if (reopenSubagentResult.outcome) return reopenSubagentResult.outcome;
        child = reopenSubagentResult.child;
        progress.startedAt = await api.memo(
          "conclave.delegate.started_at",
          new Date(api.now()).toISOString(),
          context,
        );
        if (!child) {
          const made = olderTaskId
            ? await deps.core.getTask(olderTaskId)
            : await deps.core.createChildTask(parent.taskId, SUBAGENT, { title, allowedTools });
          child = await api.memo<DelegateChild>(
            "conclave.delegate.child",
            { taskId: made.task_id, scope: made.scope ?? [] },
            context,
          );
        }
        const childScope = child.scope;
        progress.childTaskId = child.taskId;
        if (!childScope.length) {
          return await refuse(
            named.length
              ? `allowed_tools left the subagent no permitted tools: ${clipLog(named.join(", "), 300)}.`
              : "None of your tools may be used by a subagent.",
            named.length
              ? "Name others of your tools, or leave allowed_tools out."
              : "Do this piece of work yourself.",
          );
        }
        const running = recordStep("running");
        if (followUp) await running?.pushed;
        await running?.saved;

        const lead = await api.snapshot(AgentDoc, api.conversationId, context);
        const earlier = before && (Number(before.conversationId) as ConversationId);
        const previous = earlier ? await api.snapshot(AgentDoc, earlier, context) : undefined;
        const { childModel, childThinking } = chooseChildModel({
          deps,
          pool,
          args,
          api,
          followUp,
          notes,
          lead,
          previous,
        });
        const childTools = forRun(toolsFor(SUBAGENT, childScope), "child").filter((t) =>
          followUp
            ? !Array.isArray(previous?.tools) || previous.tools.includes(t.name)
            : (t.name !== MEMORY_READ && t.name !== MEMORY_SEARCH) ||
              allows(t.name === MEMORY_SEARCH ? "memory.search" : "memory.read"),
        );
        const loadedTools = toolsToPreload({ fullNames, args, followUp, notes, lead, previous, childTools });
        const searches =
          deps.deferTools && childTools.length > MAX_EAGER_CHILD_TOOLS && childTools.some((t) => t.deferred);
        const conversationId = await openChildConversation({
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
        });
        await api.details(
          { childTaskId: progress.childTaskId, conversationId: String(conversationId) },
          context,
        );
        const conversation = await api.conversation(conversationId, context);
        if (!conversation) throw new Error("Could not open the delegate's conversation.");
        await conversation.submit(
          {
            type: "input",
            content: subagentPrompt(
              args.task,
              seedPaths,
              childTools.some((t) => t.name === SEED_TOOL),
              deliverables,
            ),
            requestId: `delegate:${api.taskId}`,
            notify: { taskId: api.taskId, key: "answered" },
          },
          context,
        );
        return {
          kind: "sleep" as const,
          signals: [SubmissionSettled.key("answered")],
          checkpoint: {
            childTaskId: progress.childTaskId,
            conversationId: String(conversationId),
            startedAt: progress.startedAt,
            ...(notes.length ? { notes } : {}),
          },
        };
      } catch (err) {
        if (!context.abortSignal?.aborted) {
          await api.commit((tx) => releaseSlot(tx, max, delegateId), context).catch(() => undefined);
          await recordStep("failed", {
            error: clipLog(err instanceof Error ? err.message : String(err), 400),
          })?.saved;
        }
        throw err;
      }
    },
    cancel: cancelDelegation(deps, max),
  });
}
