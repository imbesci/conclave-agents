import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { type ConversationId, defineDoc, type Tx } from "@earendil-works/pi-durable";

import { clampThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from "./models.ts";

export type PoolModel = { provider: string; id: string; name: string; note: string };

export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";
export const BACKGROUND_ROLE_DEFAULT_THINKING: Readonly<Record<string, ThinkingLevel>> = {
  checker: "low",
  extractor: "low",
  watcher: "low",
};

export function defaultThinkingForRole(role: string): ThinkingLevel {
  return BACKGROUND_ROLE_DEFAULT_THINKING[role] ?? DEFAULT_THINKING_LEVEL;
}

export const MAX_SUBAGENT_TURNS = 40;

export type SubagentSize = "small" | "medium" | "large";

export function turnsFor(size: SubagentSize | undefined, medium: number, cap?: number): number {
  const most =
    typeof cap === "number" && Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : MAX_SUBAGENT_TURNS;
  const wanted = size === "small" ? 12 : size === "large" ? most : medium;
  return Math.min(wanted, most);
}

export function resolveEffort(
  model: Model<Api>,
  wanted: ThinkingLevel,
  person?: ThinkingLevel,
): ThinkingLevel {
  const rank = (level: ThinkingLevel) => THINKING_LEVELS.indexOf(level);
  const highest = (getSupportedThinkingLevels(model) as ThinkingLevel[]).at(-1) ?? "off";
  const ceiling = person ? (clampThinkingLevel(model, person) as ThinkingLevel) : highest;
  const level = clampThinkingLevel(model, wanted) as ThinkingLevel;
  return rank(level) > rank(ceiling) ? ceiling : level;
}

const MAX_DELIVERABLES = 20;
const fileName = (path: string) => path.trim().split("/").at(-1)!.trim();
const sameName = (a: string, b: string) => fileName(a).toLowerCase() === fileName(b).toLowerCase();

export function deliverableNames(raw: readonly string[] | undefined): string[] {
  const names: string[] = [];
  for (const name of (raw ?? []).map((n) =>
    fileName(n.replace(/[\u0000-\u001f\u007f]+/g, " ")).slice(0, 200),
  )) {
    if (name && !names.some((n) => sameName(n, name))) names.push(name);
  }
  return names.slice(0, MAX_DELIVERABLES);
}

export function missingDeliverables(
  wanted: readonly string[] | undefined,
  files: Readonly<Record<string, string>> | undefined,
): string[] {
  const exported = Object.values(files ?? {});
  return (wanted ?? []).filter((name) => !exported.some((file) => sameName(file, name)));
}

export function findFile(listing: string, name: string): string | undefined {
  try {
    const parsed = JSON.parse(listing) as { items?: { files?: { path?: unknown; type?: unknown }[] }[] };
    return (parsed.items?.[0]?.files ?? [])
      .filter((f) => f.type !== "dir" && typeof f.path === "string" && sameName(f.path, name))
      .map((f) => f.path as string)
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
  } catch {
    return undefined;
  }
}

export function exportedNames(resultText: string, artifactIds: readonly string[]): Record<string, string> {
  if (!artifactIds.length) return {};
  try {
    const { items } = JSON.parse(resultText) as { items?: { artifact_id?: unknown; name?: unknown }[] };
    return Object.fromEntries(
      (Array.isArray(items) ? items : []).flatMap(({ artifact_id: id, name }) =>
        typeof id === "string" && typeof name === "string" && name && artifactIds.includes(id)
          ? [[id, name]]
          : [],
      ),
    );
  } catch {
    return {};
  }
}

export const ConclaveSubagents = defineDoc<{
  byTask: Record<string, { conversationId: string; delegateId: string; withheld?: boolean }>;
}>({
  kind: "conclave.subagents",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ byTask: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export async function turnsTaken(tx: Tx, conversationId: ConversationId): Promise<number> {
  let turns = 0;
  let cursor: Awaited<ReturnType<Tx["scanEntries"]>>["next"];
  do {
    const page = await tx.scanEntries({ conversationId }, 200, cursor);
    for (const entry of page.items) {
      if (entry.conversationId !== conversationId) return turns;
      const message = entry.model?.[0];
      if (message?.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted")
        turns += 1;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return turns;
}

export type SubagentStatus = {
  subagent: string;
  outcome: "answered" | "turn_limit" | "failed";
  turns_used: number;
  turn_limit?: number;
  wall_seconds?: number;
  effort?: string;
  model?: string;
  exported: { artifact_id: string; name?: string }[];
  missing_deliverables?: string[];
  notes?: string[];
};

export function withStatus(answer: string, status: SubagentStatus): string {
  const said = answer.replace(/<(\/?)subagent_status/gi, "&lt;$1subagent_status");
  const json = JSON.stringify(status).replace(/</g, "\\u003c");
  return `${said}\n\n<subagent_status>${json}</subagent_status>`;
}
