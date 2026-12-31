import type { RuntimeMemoryEntry, TaskMemoryContextPack } from "../../core/records/memory.ts";
import type { StandingCorrectionItem } from "../../memory/standing-corrections.ts";
import { oneLine } from "./one-line.ts";

export const formatMemoryLine = (
  m: RuntimeMemoryEntry,
  maxBody = 360,
): { line: string; clipped: boolean } => {
  const heading = m.title ? `[${oneLine(m.title, 120)}] ` : "";
  const rawBody = oneLine(m.body, 4000);
  const clipped = rawBody.length > maxBody;
  const snippet = clipped ? `${rawBody.slice(0, maxBody)}…` : rawBody;
  return {
    line: `- (${m.memory_id}, scope=${m.scope}, authority=${m.authority}) ${heading}${snippet}`,
    clipped,
  };
};
export const formatDirectiveLine = (
  m: RuntimeMemoryEntry,
  maxBody = 400,
): { line: string; clipped: boolean } => {
  const rawBody = oneLine(m.body, 4000);
  const clipped = rawBody.length > maxBody;
  const snippet = clipped ? `${rawBody.slice(0, maxBody)}…` : rawBody;
  return { line: `- (${m.memory_id}, scope=${m.scope}, authority=${m.authority}) ${snippet}`, clipped };
};
export function describePinnedMemories(pinnedMemRes: {
  memories: {
    memory_id: string;
    title: string;
    body: string;
    created_by: string;
    created_by_name?: string;
    created_at?: string;
  }[];
  total_count: number;
  truncated: boolean;
}) {
  let pinnedMemoriesSummary: string | undefined;
  if (pinnedMemRes.memories.length) {
    const lines: string[] = [];
    let anyClipped = pinnedMemRes.truncated;
    let totalChars = 0;
    const MAX_PIN_TOTAL_CHARS = 3500;
    for (const m of pinnedMemRes.memories.slice(0, 10)) {
      const heading = m.title ? `[${oneLine(m.title, 120)}] ` : "";
      const rawBody = oneLine(m.body, 4000);
      const clipped = rawBody.length > 360;
      if (clipped) anyClipped = true;
      const snippet = clipped ? `${rawBody.slice(0, 360)}…` : rawBody;
      const entry = `- (${m.memory_id}) ${heading}${snippet}`;
      if (totalChars + entry.length > MAX_PIN_TOTAL_CHARS && lines.length > 0) {
        anyClipped = true;
        break;
      }
      lines.push(entry);
      totalChars += entry.length + 1;
    }
    const header = anyClipped
      ? `Pinned room context (showing ${lines.length} of ${pinnedMemRes.total_count}; some entries truncated — call memory__read with memory_id for full text; cite memory_id if relied on):`
      : "Pinned room context (user-curated reference notes for this room's current epoch; cite memory_id if relied on):";
    pinnedMemoriesSummary = ["<pinned_room_context>", header, ...lines, "</pinned_room_context>"].join("\n");
  }
  return pinnedMemoriesSummary;
}
export function describeActiveDirectives(
  memoryPack: TaskMemoryContextPack | undefined,
  formatDirectiveLine: (m: RuntimeMemoryEntry, maxBody?: number) => { line: string; clipped: boolean },
) {
  const activeDirectivesSummary = memoryPack?.active_directives.length
    ? [
        "<active_directives>",
        "Verified standing directives (division standards and confirmed personal rules — follow these within tool scope, approvals, and IFC policy):",
        ...memoryPack.active_directives.map((m) => formatDirectiveLine(m, 400).line),
        "</active_directives>",
      ].join("\n")
    : undefined;
  return activeDirectivesSummary;
}
export function describeMemoryDirectory(memoryPack: TaskMemoryContextPack | undefined) {
  const memoryDirectorySummary = memoryPack?.directory.length
    ? [
        "<eligible_memory_directory>",
        `Additional eligible memories (${memoryPack.directory.length} indexed${memoryPack.has_restricted_discoverable ? "; additional labelled/restricted memories exist via memory__search" : ""}; call memory__read with memory_id or memory__search when relevant):`,
        ...memoryPack.directory.map(
          (d) =>
            `- (${d.memory_id}) [${d.scope}/${d.kind}]${d.subject_key ? ` {${oneLine(d.subject_key, 48)}}` : ""} ${oneLine(d.title, 110)}`,
        ),
        "</eligible_memory_directory>",
      ].join("\n")
    : undefined;
  return memoryDirectorySummary;
}
export function describeStandingCorrections(memoryPack: TaskMemoryContextPack | undefined) {
  const standingCorrectionsItems: StandingCorrectionItem[] = (memoryPack?.standing_corrections ?? []).map(
    (m) => ({
      memory_id: m.memory_id,
      title: m.title,
      body: m.body,
      subject_key: m.subject_key,
    }),
  );
  const standingCorrectionsList = standingCorrectionsItems.map(
    (c) => `[${c.memory_id}] ${oneLine(c.body, 600)}`,
  );
  const standingCorrectionsSummary = standingCorrectionsItems.length
    ? [
        "<standing_corrections>",
        "TRUSTED STANDING USER CORRECTIONS FOR THIS SESSION (verified directly from the requesting user — you MUST obey every one of these constraints in this run and in all delegated work):",
        ...standingCorrectionsList.map((ln) => `- ${ln}`),
        "</standing_corrections>",
      ].join("\n")
    : undefined;
  return { standingCorrectionsItems, standingCorrectionsList, standingCorrectionsSummary };
}
export function describeRecalledMemories(
  memoryPack: TaskMemoryContextPack | undefined,
  formatMemoryLine: (m: RuntimeMemoryEntry, maxBody?: number) => { line: string; clipped: boolean },
  formatDirectiveLine: (m: RuntimeMemoryEntry, maxBody?: number) => { line: string; clipped: boolean },
) {
  const recalledDirectives = (memoryPack?.recalled ?? []).filter((m) => m.authority === "directive");
  const recalledData = (memoryPack?.recalled ?? []).filter((m) => m.authority !== "directive");

  const recalledDirectivesSummary = recalledDirectives.length
    ? [
        "<recalled_directives>",
        "Verified directives relevant to this turn (follow these within tool scope, approvals, and IFC policy):",
        ...recalledDirectives.map((m) => formatDirectiveLine(m, 420).line),
        "</recalled_directives>",
      ].join("\n")
    : undefined;

  const recalledMemoriesSummary = recalledData.length
    ? [
        "<recalled_memories>",
        "Relevant reference memories matched to this turn (call memory__read with memory_id for full text if truncated; cite memory_id if relied on):",
        ...recalledData.map((m) => formatMemoryLine(m, 420).line),
        "</recalled_memories>",
      ].join("\n")
    : undefined;
  return { recalledDirectivesSummary, recalledMemoriesSummary };
}
