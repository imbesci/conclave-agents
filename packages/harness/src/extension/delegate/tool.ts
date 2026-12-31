import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineTool,
  SubmissionSettled,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { PoolModel } from "../../delegation/effort.ts";
import { acquireSlot, releaseSlot, SlotGranted, subagentLimit } from "../../delegation/slots.ts";
import { ConclaveSubagents } from "../../delegation/subagents.ts";
import type { Deps } from "../dependencies.ts";
import { WAITING_FOR_SLOT } from "../steps/gates.ts";
import { recordDelegateStep } from "../steps/recording.ts";
import { clipLog, text } from "../steps/summaries.ts";
import { ConclaveTask } from "../task-documents.ts";
import {
  createDelegateCall,
  createDelegation,
  type DelegateSetup,
  type Delegation,
  giveBackSlot,
  refuseDelegation,
} from "./delegation.ts";
import { finishDelegation } from "./finishing.ts";
import { delegateParameters } from "./parameters.ts";
import { shortTitle } from "./prompt.ts";
import { startSubagent } from "./starting.ts";
import { addToolsForFiles, unavailableTools } from "./tools.ts";
import { type DelegateArgs, type DelegateCheckpoint, type DelegateChild, SUBAGENT } from "./types.ts";

type DelegateApi = ToolExecutionApi<JsonValue, DelegateCheckpoint>;

export function delegateTool(
  deps: Deps,
  toolsFor: DelegateSetup["toolsFor"],
  fullNames: ReadonlyMap<string, string>,
  search: ToolRegistration,
): ToolRegistration {
  const pool = deps.enabledModels?.() ?? [];
  const params = delegateParameters();
  const maxSubagents = subagentLimit(deps.maxConcurrentSubagents);
  return defineTool<typeof params, JsonValue, DelegateCheckpoint>({
    name: "delegate",
    description: describeTool(pool),
    parameters: params,
    replay: "safe",
    execute: delegateWork({ deps, toolsFor, fullNames, search, pool, maxSubagents }),
    cancel: cancelDelegation(deps, maxSubagents),
  });
}

function describeTool(pool: PoolModel[]): string {
  const models = pool.map(
    (m) => `- ${m.id} (${clipLog(m.name, 80)})${m.note ? `: ${clipLog(m.note, 300)}` : ""}`,
  );
  return (
    "Hand a self-contained piece of work to a subagent and get its answer and exported files back. It has your tools and a Python sandbox of its own, but sees nothing of this conversation. Call this several times in one turn to have pieces worked on in parallel. The result ends with a status: turns used, files exported, deliverables missing, and the subagent's id." +
    (models.length ? `\n\nModels for \`model\`:\n${models.join("\n")}` : "")
  );
}

function delegateWork(setup: DelegateSetup) {
  return async (args: DelegateArgs, api: DelegateApi, context: Context) => {
    const parent = await api.snapshot(ConclaveTask, api.conversationId, context);
    const call = createDelegateCall(setup, { args, api, context }, parent);
    const started = api.checkpoint && "childTaskId" in api.checkpoint ? api.checkpoint : undefined;
    if (started) {
      const settled = await api.readSignal(SubmissionSettled, "answered", context);
      if (settled?.kind === "value") {
        await giveBackSlot(call);
        return finishDelegation(call, started, settled);
      }
    }
    if (!parent?.taskId) return { output: text("This conversation has no Conclave task."), isError: true };
    return delegate(createDelegation(call, parent));
  };
}

async function delegate(delegation: Delegation) {
  const { api, context, progress, followUp, namedTools, notes } = delegation;
  const child = await api.memo<DelegateChild>("conclave.delegate.child", context);
  const olderTaskId = child ? undefined : await api.memo<string>("conclave.delegate.task", context);
  progress.childTaskId = child?.taskId ?? olderTaskId;
  const before = followUp
    ? (await api.snapshot(ConclaveSubagents, api.conversationId, context))?.byTask[followUp]
    : undefined;
  if (followUp && !before) {
    return refuseDelegation(
      delegation,
      `continue names no finished subagent of yours: ${clipLog(followUp, 100)}.`,
      "Nothing was started. Give the `subagent` id from the status of an earlier `delegate` result, or leave continue out to start a new subagent.",
    );
  }
  if (followUp && namedTools.length)
    notes.push("allowed_tools was ignored: a subagent keeps the tools it started with");
  const unavailable = await unavailableTools(delegation);
  if (unavailable.length) {
    return refuseDelegation(
      delegation,
      `allowed_tools names tools you don't have: ${clipLog(unavailable.join(", "), 300)}.`,
      "No subagent was started. Name only tools of your own, like store1.search or sandbox.*, or leave allowed_tools out.",
    );
  }
  addToolsForFiles(delegation);

  const queued = await waitForSlot(delegation);
  if (queued) return queued;
  try {
    return await startSubagent(delegation, { child, olderTaskId, before });
  } catch (err) {
    if (!context.abortSignal?.aborted) await recordCrash(delegation, err);
    throw err;
  }
}

async function waitForSlot({ api, context, maxSubagents, delegateId, recordStep }: Delegation) {
  const queued = api.checkpoint && "phase" in api.checkpoint ? api.checkpoint : undefined;
  const attempt = (queued?.attempt ?? 0) + 1;
  const slotKey = await api.commit(
    (tx) => acquireSlot(tx, maxSubagents, { taskId: delegateId, signalKey: `slot:${attempt}`, delegateId }),
    context,
  );
  if (!slotKey) return undefined;
  await recordStep("queued", { detail: WAITING_FOR_SLOT })?.saved;
  return {
    kind: "sleep" as const,
    signals: [SlotGranted.key(slotKey)],
    checkpoint: { phase: "queued" as const, slotKey, attempt },
  };
}

async function recordCrash(delegation: Delegation, err: unknown) {
  await giveBackSlot(delegation).catch(() => undefined);
  const error = clipLog(err instanceof Error ? err.message : String(err), 400);
  await delegation.recordStep("failed", { error })?.saved;
}

function cancelDelegation(deps: Deps, maxSubagents: number) {
  return async (args: DelegateArgs, api: DelegateApi, context: Context) => {
    await api.commit((tx) => releaseSlot(tx, maxSubagents, String(api.taskId)), context);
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
