import { toolMatches } from "@conclave/agent-defs";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type AgentState,
  type ToolRegistration,
  type ToolExecutionApi,
  type SignalKey,
  type SubmissionId,
  type ConversationId,
  type SubmissionNotify,
  type EntryId,
  AgentDoc,
} from "@earendil-works/pi-durable";
import type { TelemetryCarrier } from "@earendil-works/pi-telemetry";
import { toolsNamedIn } from "../../tool-search/directory.ts";
import { clipLog } from "../steps/summaries.ts";
import { toolPattern } from "./prompt.ts";
import type { DelegateArgs, DelegateCheckpoint, DelegateProgress } from "./types.ts";

export function toolsToPreload({
  fullNames,
  args,
  followUp,
  notes,
  lead,
  previous,
  childTools,
}: {
  fullNames: ReadonlyMap<string, string>;
  args: DelegateArgs;
  followUp: string | undefined;
  notes: string[];
  lead: Readonly<AgentState> | undefined;
  previous: Readonly<AgentState> | undefined;
  childTools: ToolRegistration[];
}) {
  const preload = [...new Set((args.preload_tools ?? []).map((n) => n.trim()).filter(Boolean))].map(
    (name) => ({
      name,
      tools: childTools.filter((t) =>
        toolMatches(toolPattern(name, fullNames), fullNames.get(t.name) ?? t.name),
      ),
    }),
  );
  const unknown = preload.filter((p) => !p.tools.length).map((p) => p.name);
  if (unknown.length) {
    notes.push(
      `preload_tools was ignored for tools the subagent doesn't have: ${clipLog(unknown.join(", "), 200)}`,
    );
  }
  const loadedBy = (state: typeof lead) =>
    Array.isArray(state?.modelTools) ? state.modelTools : (state?.modelTools?.add ?? []);
  const loaded = new Set([
    ...loadedBy(followUp ? previous : lead),
    ...preload.flatMap((p) => p.tools.map((t) => t.name)),
    ...toolsNamedIn(
      args.task,
      childTools
        .filter((t) => t.deferred)
        .map((t) => ({ name: t.name, full: fullNames.get(t.name) ?? t.name })),
    ),
  ]);
  const loadedTools = childTools.filter((t) => t.deferred && loaded.has(t.name));
  return loadedTools;
}
export async function narrowAllowedTools({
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
}: {
  fullNames: ReadonlyMap<string, string>;
  api: ToolExecutionApi<JsonValue, DelegateCheckpoint>;
  context: Context;
  progress: DelegateProgress;
  seedPaths: string[];
  named: string[];
  allowedTools: string[] | undefined;
  allows: (tool: string) => boolean;
  deliverables: string[];
  followUp: string | undefined;
  refuse: (
    error: string,
    advice: string,
  ) => Promise<{ output: { type: "text"; text: string }[]; isError: boolean }>;
}): Promise<
  | { output: { type: "text"; text: string }[]; isError: boolean }
  | {
      kind: "sleep";
      signals: SignalKey<{ granted: boolean }>[];
      checkpoint: { phase: "queued"; slotKey: string; attempt: number };
    }
  | {
      kind: "sleep";
      signals: SignalKey<
        | ({
            readonly trace?: TelemetryCarrier;
            readonly id: SubmissionId;
            readonly conversationId: ConversationId;
            readonly requestId?: string;
            readonly notify?: SubmissionNotify;
          } & { readonly type: "input" } & {
            readonly status: "done";
            readonly entry: EntryId;
            readonly answer: EntryId;
            readonly reason?: never;
            readonly detail?: never;
          } & { readonly status: "done" | "unanswered" })
        | ({
            readonly trace?: TelemetryCarrier;
            readonly id: SubmissionId;
            readonly conversationId: ConversationId;
            readonly requestId?: string;
            readonly notify?: SubmissionNotify;
          } & { readonly type: "input" } & {
            readonly status: "unanswered";
            readonly entry?: EntryId;
            readonly answer?: never;
            readonly reason: string;
            readonly detail?: JsonValue;
          } & { readonly status: "done" | "unanswered" })
        | ({
            readonly trace?: TelemetryCarrier;
            readonly id: SubmissionId;
            readonly conversationId: ConversationId;
            readonly requestId?: string;
            readonly notify?: SubmissionNotify;
          } & { readonly type: "write" } & {
            readonly status: "done";
            readonly entry: EntryId;
            readonly answer?: never;
            readonly reason?: never;
            readonly detail?: never;
          } & { readonly status: "done" | "unanswered" })
        | ({
            readonly trace?: TelemetryCarrier;
            readonly id: SubmissionId;
            readonly conversationId: ConversationId;
            readonly requestId?: string;
            readonly notify?: SubmissionNotify;
          } & { readonly type: "write" } & {
            readonly status: "unanswered";
            readonly entry?: never;
            readonly answer?: never;
            readonly reason: string;
            readonly detail?: JsonValue;
          } & { readonly status: "done" | "unanswered" })
        | ({
            readonly trace?: TelemetryCarrier;
            readonly id: SubmissionId;
            readonly conversationId: ConversationId;
            readonly requestId?: string;
            readonly notify?: SubmissionNotify;
          } & { readonly type: "continue" } & {
            readonly status: "done";
            readonly entry?: never;
            readonly answer: EntryId;
            readonly reason?: never;
            readonly detail?: never;
          } & { readonly status: "done" | "unanswered" })
        | ({
            readonly trace?: TelemetryCarrier;
            readonly id: SubmissionId;
            readonly conversationId: ConversationId;
            readonly requestId?: string;
            readonly notify?: SubmissionNotify;
          } & { readonly type: "continue" } & {
            readonly status: "unanswered";
            readonly entry?: never;
            readonly answer?: never;
            readonly reason: string;
            readonly detail?: JsonValue;
          } & { readonly status: "done" | "unanswered" })
      >[];
      checkpoint: {
        notes?: string[] | undefined;
        childTaskId: string;
        conversationId: string;
        startedAt: string;
        phase?: undefined;
        slotKey?: undefined;
        attempt?: undefined;
      };
    }
  | undefined
> {
  if (named.length && !progress.childTaskId && !followUp) {
    const enabled = (await api.snapshot(AgentDoc, api.conversationId, context))?.tools;
    const has = new Set((Array.isArray(enabled) ? enabled : []).map((name) => fullNames.get(name) ?? name));
    if ([...has].some((tool) => tool.startsWith("sandbox."))) has.add("sandbox.seed_from_parent");
    const unavailable = named.filter(
      (n) => ![...has].some((tool) => toolMatches(toolPattern(n, fullNames), tool)),
    );
    if (unavailable.length) {
      return refuse(
        `allowed_tools names tools you don't have: ${clipLog(unavailable.join(", "), 300)}.`,
        "No subagent was started. Name only tools of your own, like store1.search or sandbox.*, or leave allowed_tools out.",
      );
    }
  }
  if (
    seedPaths.length &&
    allowedTools?.some((p) => p.startsWith("sandbox.")) &&
    !allows("sandbox.seed_from_parent")
  ) {
    allowedTools.push("sandbox.seed_from_parent");
  }
  if (
    deliverables.length &&
    allowedTools?.some((p) => p.startsWith("sandbox.")) &&
    !allows("sandbox.export")
  ) {
    allowedTools.push("sandbox.export");
  }
  return undefined;
}
