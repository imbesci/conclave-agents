import { agent } from "@conclave/agent-defs";
import type { Usage } from "@earendil-works/pi-ai";
import { conclaveExtension } from "../extension/create.ts";
import type { Deps } from "../extension/dependencies.ts";
import { mayAskPeople } from "./assignment.ts";
import type { Gathered } from "./context/gathering.ts";
import { positiveInt } from "./limits.ts";
import type { ChosenModels } from "./models/choosing.ts";
import type { Assignment, OpenRun } from "./state.ts";

const ABOUT_A_DIAGRAM = /\brender_mode=diagram\b|<current_diagram_scene>|\bdiagrams__update\b/;

export type UsageRecorder = { record: (key: string, usage: Usage) => Promise<void> };

type ExtensionSetup = {
  assignment: Assignment;
  gathered: Gathered;
  models: ChosenModels;
  recorder: UsageRecorder;
} & Pick<OpenRun, "inTurn" | "stopping" | "maxSubagents">;

export function discoversToolsOnDemand(
  { deps, def, isBackground, isWorkflow }: Assignment,
  { activeModels }: Gathered,
): boolean {
  const isFauxTestModel = !activeModels.liveSwitchable && Boolean(activeModels.faux);
  return (
    (!isBackground || isWorkflow) &&
    def.role === "lead" &&
    (deps.toolDiscovery === "deferred" || (deps.toolDiscovery !== "eager" && !isFauxTestModel))
  );
}

export function instructionsByRole({ rtCfg }: Gathered) {
  return (role: string): string => {
    const custom = rtCfg?.system_prompts?.[role];
    if (typeof custom === "string" && custom.trim()) return custom;
    return agent(role).instructions;
  };
}

function modelOptions({ gathered, models, maxSubagents }: ExtensionSetup) {
  return {
    modelForTier: (tier) => {
      const ref = models.resolveModelForTier(tier);
      return ref.modelId ? ref : undefined;
    },
    instructionsForRole: instructionsByRole(gathered),
    thinkingLevelForRole: models.resolveThinkingLevelForRole,
    requestedThinking: models.requestedThinking,
    enabledModels: () => models.pool,
    isEnabledModel: (id) => models.pool.some((m) => m.id === id),
    explainFailure: models.explainFailure,
    maxSubagentTurns: positiveInt(models.cfg.max_subagent_turns),
    maxConcurrentSubagents: maxSubagents,
  } satisfies Partial<Deps>;
}

function toolOptions({ assignment, gathered }: ExtensionSetup) {
  const { task } = assignment;
  return {
    featureTools: gathered.featureTools,
    extraReplaySafe: gathered.room.extraReplaySafe,
    disabledToolPatterns: [
      ...new Set([...(gathered.rtCfg?.disabled_feature_tools ?? []), ...(task.disabled_feature_tools ?? [])]),
    ],
    dynamicServers: gathered.connectors.dynamicServers,
    connectorMeta: gathered.connectors.connectorMeta,
    deferTools: discoversToolsOnDemand(assignment, gathered),
    eagerDiagramTools: !assignment.isBackground && ABOUT_A_DIAGRAM.test(assignment.input.prompt),
    unavailableServers: gathered.unavailableServers,
    unconnectedServices: gathered.connectors.unconnectedServices,
  } satisfies Partial<Deps>;
}

function roomOptions({ assignment, gathered }: ExtensionSetup) {
  const { isBackground, resultSchema, noticed } = assignment;
  const { room, memoryPack } = gathered;
  return {
    roomFilesSummary: room.roomFilesSummary,
    pinnedMemoriesSummary: room.pinnedMemoriesSummary,
    activeDirectivesSummary: room.activeDirectivesSummary,
    memoryDirectorySummary: room.memoryDirectorySummary,
    standingCorrectionsSummary: room.standingCorrectionsSummary,
    standingCorrectionsList: room.standingCorrectionsList,
    recalledDirectivesSummary: room.recalledDirectivesSummary,
    recalledMemoriesSummary: room.recalledMemoriesSummary,
    hasAutonomousMemory:
      !isBackground &&
      !resultSchema &&
      Boolean(memoryPack) &&
      memoryPack?.autonomous_memory_enabled !== false,
    hasReadableMemories: Boolean(room.pinnedMemoriesSummary || memoryPack?.eligible_count),
    skillsSummary: room.skillsSummary,
    calculatorsSummary: room.calculatorsText,
    calculatorRules: room.calculatorRulesText,
    hasDiscoverableCalculators: gathered.taskCalculators.length > 0 || noticed.calculatorsFailed,
    slidePacksSummary: room.slidePacksText,
    slidePackRules: room.slidePackRulesText,
    hasDiscoverableSlidePacks: gathered.taskSlidePacks.length > 0,
    conversationHistorySummary: room.conversationHistorySummary,
    earlierThreadMessagesHidden: gathered.earlierMessagesHidden,
  } satisfies Partial<Deps>;
}

function answeringOptions({ assignment }: ExtensionSetup) {
  const { task, isBackground, isWorkflow, resultSchema, noticed } = assignment;
  return {
    resultSchema,
    isBackground,
    canAsk: mayAskPeople(assignment),
    nobodyAnswers: isBackground || isWorkflow || task.unattended === true,
    onTaskStopped: () => {
      noticed.sawTaskStopped = true;
    },
  } satisfies Partial<Deps>;
}

export function createExtension(setup: ExtensionSetup) {
  const { deps, input } = setup.assignment;
  return conclaveExtension(setup.gathered.tools, {
    core: deps.core,
    bridge: deps.bridge,
    parks: deps.parks,
    steps: deps.steps,
    workflowId: input.workflowId,
    inTurn: setup.inTurn,
    stopping: setup.stopping.signal,
    recordUsage: (key, usage) => setup.recorder.record(key, usage),
    ...modelOptions(setup),
    ...toolOptions(setup),
    ...roomOptions(setup),
    ...answeringOptions(setup),
  });
}
