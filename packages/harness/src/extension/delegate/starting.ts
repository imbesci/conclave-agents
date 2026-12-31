import { agent, toolMatches } from "@conclave/agent-defs";
import { AgentDoc, type ConversationId, SubmissionSettled } from "@earendil-works/pi-durable";
import type { FinishedSubagent } from "../../delegation/subagents.ts";
import { clipLog } from "../steps/summaries.ts";
import { forRun } from "../tool-rules/child-tools.ts";
import { MEMORY_READ, MEMORY_SEARCH, SEED_TOOL } from "../tool-rules/names.ts";
import { chooseChildModel, openChildConversation } from "./child-conversation.ts";
import { reopenSubagent } from "./continuing.ts";
import { type Delegation, refuseDelegation } from "./delegation.ts";
import { subagentPrompt } from "./prompt.ts";
import { toolsToPreload } from "./tools.ts";
import { type DelegateChild, MAX_EAGER_CHILD_TOOLS, SUBAGENT } from "./types.ts";

type KnownSubagent = {
  child: DelegateChild | undefined;
  olderTaskId: string | undefined;
  before: FinishedSubagent | undefined;
};

export async function startSubagent(delegation: Delegation, known: KnownSubagent) {
  const { api, context, progress, followUp, recordStep } = delegation;
  const def = agent(SUBAGENT);
  const reopened = await reopenSubagent(delegation, known.child);
  if (reopened.outcome) return reopened.outcome;
  progress.startedAt = await api.memo(
    "conclave.delegate.started_at",
    new Date(api.now()).toISOString(),
    context,
  );
  const child = reopened.child ?? (await createChildTask(delegation, known.olderTaskId));
  progress.childTaskId = child.taskId;
  if (!child.scope.length) return await refuseWithoutTools(delegation);

  const running = recordStep("running");
  if (followUp) await running?.pushed;
  await running?.saved;

  const lead = await api.snapshot(AgentDoc, api.conversationId, context);
  const earlier = known.before && (Number(known.before.conversationId) as ConversationId);
  const previous = earlier ? await api.snapshot(AgentDoc, earlier, context) : undefined;
  const states = { lead, previous };
  const chosen = chooseChildModel(delegation, states);
  const childTools = toolsOfChild(delegation, child.scope, previous?.tools);
  const conversationId = await openChildConversation(delegation, {
    ...chosen,
    before: known.before,
    def,
    earlier,
    previous,
    childTools,
    loadedTools: toolsToPreload(delegation, states, childTools),
    searches: needsToolSearch(delegation, childTools),
  });
  return handOver(delegation, child.taskId, conversationId, childTools);
}

async function createChildTask(
  { deps, api, context, parent, title, allowedTools }: Delegation,
  olderTaskId: string | undefined,
): Promise<DelegateChild> {
  const made = olderTaskId
    ? await deps.core.getTask(olderTaskId)
    : await deps.core.createChildTask(parent.taskId, SUBAGENT, { title, allowedTools });
  return api.memo<DelegateChild>(
    "conclave.delegate.child",
    { taskId: made.task_id, scope: made.scope ?? [] },
    context,
  );
}

function refuseWithoutTools(delegation: Delegation) {
  const { namedTools } = delegation;
  if (!namedTools.length) {
    return refuseDelegation(
      delegation,
      "None of your tools may be used by a subagent.",
      "Do this piece of work yourself.",
    );
  }
  return refuseDelegation(
    delegation,
    `allowed_tools left the subagent no permitted tools: ${clipLog(namedTools.join(", "), 300)}.`,
    "Name others of your tools, or leave allowed_tools out.",
  );
}

function toolsOfChild(
  { toolsFor, followUp, allowedTools }: Delegation,
  scope: string[],
  previousTools: unknown,
) {
  const allows = (tool: string) => !allowedTools || allowedTools.some((p) => toolMatches(p, tool));
  return forRun(toolsFor(SUBAGENT, scope), "child").filter(({ name }) => {
    if (followUp) return !Array.isArray(previousTools) || previousTools.includes(name);
    if (name === MEMORY_SEARCH) return allows("memory.search");
    if (name === MEMORY_READ) return allows("memory.read");
    return true;
  });
}

function needsToolSearch({ deps }: Delegation, childTools: ReturnType<typeof toolsOfChild>) {
  return deps.deferTools && childTools.length > MAX_EAGER_CHILD_TOOLS && childTools.some((t) => t.deferred);
}

async function handOver(
  { args, api, context, seedPaths, deliverables, progress, notes }: Delegation,
  childTaskId: string,
  conversationId: ConversationId,
  childTools: ReturnType<typeof toolsOfChild>,
) {
  await api.details({ childTaskId, conversationId: String(conversationId) }, context);
  const conversation = await api.conversation(conversationId, context);
  if (!conversation) throw new Error("Could not open the delegate's conversation.");
  const canSeed = childTools.some((t) => t.name === SEED_TOOL);
  await conversation.submit(
    {
      type: "input",
      content: subagentPrompt(args.task, seedPaths, canSeed, deliverables),
      requestId: `delegate:${api.taskId}`,
      notify: { taskId: api.taskId, key: "answered" },
    },
    context,
  );
  return {
    kind: "sleep" as const,
    signals: [SubmissionSettled.key("answered")],
    checkpoint: {
      childTaskId,
      conversationId: String(conversationId),
      startedAt: progress.startedAt!,
      ...(notes.length ? { notes } : {}),
    },
  };
}
