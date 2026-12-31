import { loadFeatureTools } from "../../tools/loading.ts";
import { resolveConnectors } from "../connectors.ts";
import { loadProviderSettings } from "../models/provider-settings.ts";
import type { Assignment } from "../state.ts";
import { discover } from "../tool-catalog.ts";
import type { RunOutcome } from "../types.ts";
import { describeRoom } from "./describing.ts";
import { fetchRoomContext, type LoadedMemory } from "./loading.ts";

export async function gatherForRun(assignment: Assignment) {
  const { task, deps, isBackground, noticed } = assignment;
  const roomContextPromise = fetchRoomContext(assignment);
  const featureToolsPromise = loadFeatureTools(deps.core);

  const provider = await loadProviderSettings(deps);
  if (provider.outcome) return { outcome: provider.outcome };
  const { rtCfg, activeModels, cfgProvider, effectiveProvider, openRouterSecretPromise } = provider;

  const connectors = await resolveConnectors(task, deps, rtCfg);
  const [catalog, openRouterSecret, roomContext, featureTools] = await Promise.all([
    discover(task, deps, isBackground, connectors.dynamicServers, connectors.disabledConnectors),
    openRouterSecretPromise,
    roomContextPromise,
    featureToolsPromise,
  ]);
  const [roomFiles, memory, taskSkills, taskCalculators, taskSlidePacks, historyRes] = roomContext;

  if (noticed.sawInit409 && !(await isStillRunning(assignment)))
    return { outcome: { kind: "cancelled" } satisfies RunOutcome };

  const room = describeRoom({
    noticed,
    rtCfg,
    roomFiles,
    taskSkills,
    taskCalculators,
    taskSlidePacks,
    historyRes,
    memoryPack: memory.pack,
    pinnedMemRes: pinnedMemories(memory),
  });
  if (openRouterSecret.error)
    return { outcome: { kind: "failed", reason: openRouterSecret.error } satisfies RunOutcome };

  return {
    gathered: {
      rtCfg,
      activeModels,
      cfgProvider,
      effectiveProvider,
      openRouterKey: openRouterSecret.key,
      connectors,
      tools: catalog.tools,
      unavailableServers: catalog.unavailable,
      featureTools,
      memoryPack: memory.pack,
      taskCalculators,
      taskSlidePacks,
      earlierMessagesHidden: Boolean(historyRes.earlier_messages_hidden),
      room,
    },
  };
}
export type Gathered = NonNullable<Awaited<ReturnType<typeof gatherForRun>>["gathered"]>;

async function isStillRunning({ deps, task }: Assignment): Promise<boolean> {
  const latest = await deps.core.getTask(task.task_id).catch(() => task);
  return latest.status === "running";
}

function pinnedMemories({ pack, legacyPinned }: LoadedMemory) {
  if (!pack) return legacyPinned ?? { memories: [], total_count: 0, truncated: false };
  const notes = pack.pinned_room_notes;
  return {
    memories: notes,
    total_count: notes.length,
    truncated: notes.some((note) => Boolean(note.truncated)),
  };
}
