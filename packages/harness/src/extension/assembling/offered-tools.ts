import type { ToolRegistration } from "@earendil-works/pi-durable";
import { FEATURE_TOOLS } from "../../tools/index.ts";
import type { Deps } from "../dependencies.ts";
import { artifactTools } from "../platform-tools/artifacts.ts";
import { featureTool } from "../platform-tools/feature-tools.ts";
import { roomFileTools } from "../platform-tools/room-files.ts";
import { skillTools } from "../platform-tools/skills.ts";
import { EAGER_LEAD_TOOLS } from "../tool-rules/eager.ts";
import { MEMORY_WRITE_NAMES, MEMORY_SEARCH, MEMORY_READ } from "../tool-rules/names.ts";

export function addPlatformTools(deps: Deps, byName: Map<string, ToolRegistration>) {
  const [rfSearch, rfRead] = roomFileTools(deps);
  if (rfSearch) byName.set("room_files.search", rfSearch);
  if (rfRead) byName.set("room_files.read", rfRead);
  const [skLoad] = skillTools(deps);
  if (skLoad) byName.set("skills.load", skLoad);
  const [artRead, artCreate, artRevise] = artifactTools(deps);
  const maybeDefer = (t: ToolRegistration): ToolRegistration =>
    deps.deferTools && !EAGER_LEAD_TOOLS.has(t.name) ? { ...t, deferred: true } : t;
  if (artRead) byName.set("artifacts.read", maybeDefer(artRead));
  if (artCreate) byName.set("artifacts.create", maybeDefer(artCreate));
  if (artRevise) byName.set("artifacts.revise", maybeDefer(artRevise));
  for (const spec of deps.featureTools ?? FEATURE_TOOLS) {
    if (!byName.has(spec.name)) byName.set(spec.name, featureTool(spec, deps));
  }
}
export function addMemoryTools({
  deps,
  memToolList,
  patternMatchesAny,
  disabledTools,
  role,
  scope,
  out,
  isInteractiveChat,
  hasTools,
}: {
  deps: Deps;
  memToolList: { full: string; tool: ToolRegistration }[];
  patternMatchesAny: (patterns: readonly string[], fullTool: string) => boolean;
  disabledTools: readonly string[];
  role: string;
  scope: readonly string[] | undefined;
  out: ToolRegistration[];
  isInteractiveChat: boolean;
  hasTools: boolean;
}) {
  for (const { full, tool } of memToolList) {
    if (disabledTools.length && patternMatchesAny(disabledTools, full)) continue;
    if (MEMORY_WRITE_NAMES.has(tool.name)) {
      if (role === "lead" && isInteractiveChat && deps.hasAutonomousMemory === true && hasTools) {
        out.push(tool);
      }
    } else if (tool.name === MEMORY_SEARCH) {
      if (
        deps.hasAutonomousMemory === true &&
        hasTools &&
        (isInteractiveChat || !scope || patternMatchesAny(scope, full))
      ) {
        out.push(tool);
      }
    } else if (tool.name === MEMORY_READ) {
      if (
        (deps.pinnedMemoriesSummary || deps.hasReadableMemories || deps.hasAutonomousMemory === true) &&
        hasTools &&
        (isInteractiveChat || !scope || patternMatchesAny(scope, full))
      ) {
        out.push(tool);
      }
    }
  }
}
