import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { deliverableNames } from "../../delegation/deliverables.ts";
import type { PoolModel } from "../../delegation/effort.ts";
import { releaseSlot } from "../../delegation/slots.ts";
import type { Deps } from "../dependencies.ts";
import type { StepStatus } from "../steps/gates.ts";
import { recordDelegateStep } from "../steps/recording.ts";
import { clipLog, type StepLogInfo, text } from "../steps/summaries.ts";
import type { ConclaveTaskDoc } from "../task-documents.ts";
import { shortTitle, toolPattern } from "./prompt.ts";
import { type DelegateArgs, type DelegateCheckpoint, type DelegateProgress, SUBAGENT } from "./types.ts";

export type DelegateSetup = {
  deps: Deps;
  toolsFor: (role: string, scope?: readonly string[]) => ToolRegistration[];
  fullNames: ReadonlyMap<string, string>;
  search: ToolRegistration;
  pool: PoolModel[];
  maxSubagents: number;
};
export type DelegateCall = DelegateSetup & {
  args: DelegateArgs;
  api: ToolExecutionApi<JsonValue, DelegateCheckpoint>;
  context: Context;
  delegateId: string;
  title: string;
  argsPreview: string;
  progress: DelegateProgress;
  recordStep: (status: StepStatus, info?: StepLogInfo) => ReturnType<typeof recordDelegateStep> | undefined;
};
export type Delegation = DelegateCall & {
  parent: Readonly<ConclaveTaskDoc>;
  seedPaths: string[];
  namedTools: string[];
  allowedTools: string[] | undefined;
  deliverables: string[];
  followUp: string | undefined;
  notes: string[];
};

export function createDelegateCall(
  setup: DelegateSetup,
  { args, api, context }: Pick<DelegateCall, "args" | "api" | "context">,
  parent: Readonly<ConclaveTaskDoc> | undefined,
): DelegateCall {
  const started = api.checkpoint && "childTaskId" in api.checkpoint ? api.checkpoint : undefined;
  const progress: DelegateProgress = { childTaskId: started?.childTaskId, startedAt: started?.startedAt };
  const delegateId = String(api.taskId);
  const title = shortTitle(args.title);
  const argsPreview = clipLog(args.task, 200);
  const recordStep: DelegateCall["recordStep"] = (status, info = {}) =>
    parent?.taskId
      ? recordDelegateStep(
          setup.deps,
          parent,
          { piTaskId: delegateId, role: SUBAGENT, title, argsPreview, ...progress },
          status,
          info,
        )
      : undefined;
  return { ...setup, args, api, context, delegateId, title, argsPreview, progress, recordStep };
}

export function createDelegation(call: DelegateCall, parent: Readonly<ConclaveTaskDoc>): Delegation {
  const { args, fullNames } = call;
  const namedTools = distinctNames(args.allowed_tools);
  return {
    ...call,
    parent,
    seedPaths: distinctNames(args.seed_paths),
    namedTools,
    allowedTools: namedTools.length
      ? [...new Set(namedTools.map((name) => toolPattern(name, fullNames)))]
      : undefined,
    deliverables: deliverableNames(args.deliverables),
    followUp: args.continue?.trim() || undefined,
    notes: [],
  };
}

export function distinctNames(names: string[] | undefined): string[] {
  return [...new Set((names ?? []).map((name) => name.trim()).filter(Boolean))];
}

export async function giveBackSlot({ api, context, maxSubagents, delegateId }: DelegateCall) {
  await api.commit((tx) => releaseSlot(tx, maxSubagents, delegateId), context);
}

export async function refuseDelegation(delegation: Delegation, error: string, advice: string) {
  const { deps, progress, followUp, recordStep } = delegation;
  await giveBackSlot(delegation);
  const step = recordStep("failed", { error });
  await step?.pushed;
  if (progress.childTaskId && !followUp)
    await deps.core.setStatus(progress.childTaskId, "failed").catch(() => undefined);
  await step?.saved;
  return { output: text(`${error} ${advice}`), isError: true };
}
