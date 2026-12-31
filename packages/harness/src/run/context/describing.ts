import type { CoreClient } from "../../core/client/client.ts";
import type { LoadedHistory, LoadedRoomFiles, LoadedSkills } from "./loading.ts";
import type { RuntimeConfigSnapshot } from "../../core/settings.ts";
import type { TaskCalculatorCatalogItem, TaskSlidePackCatalogItem } from "../../core/records/calculators.ts";
import type { TaskMemoryContextPack } from "../../core/records/memory.ts";
import { calculatorsSummary, calculatorRules } from "../../prompt-notes/house-calculators.ts";
import { slidePacksSummary, slidePackRules } from "../../prompt-notes/slide-packs.ts";
import type { NoticedOnTheWay } from "../state.ts";
import { describeConversationHistory } from "./history.ts";
import {
  describePinnedMemories,
  describeActiveDirectives,
  formatDirectiveLine,
  describeMemoryDirectory,
  describeStandingCorrections,
  describeRecalledMemories,
  formatMemoryLine,
} from "./memories.ts";
import { oneLine } from "./one-line.ts";
import { describeRoomFiles } from "./room-files.ts";
import { describeSkills } from "./skills.ts";

export function describeRoom({
  noticed,
  rtCfg,
  roomFiles,
  taskSkills,
  taskCalculators,
  taskSlidePacks,
  historyRes,
  memoryPack,
  pinnedMemRes,
}: {
  noticed: NoticedOnTheWay;
  rtCfg: RuntimeConfigSnapshot | undefined;
  roomFiles: LoadedRoomFiles;
  taskSkills: LoadedSkills;
  taskCalculators: TaskCalculatorCatalogItem[];
  taskSlidePacks: TaskSlidePackCatalogItem[];
  historyRes: LoadedHistory;
  memoryPack: TaskMemoryContextPack | undefined;
  pinnedMemRes: Awaited<ReturnType<CoreClient["listTaskMemories"]>>;
}) {
  const roomFilesSummary = describeRoomFiles(roomFiles);

  const pinnedMemoriesSummary = describePinnedMemories(pinnedMemRes);

  const activeDirectivesSummary = describeActiveDirectives(memoryPack, formatDirectiveLine);

  const memoryDirectorySummary = describeMemoryDirectory(memoryPack);

  const { standingCorrectionsItems, standingCorrectionsList, standingCorrectionsSummary } =
    describeStandingCorrections(memoryPack);

  const { recalledDirectivesSummary, recalledMemoriesSummary } = describeRecalledMemories(
    memoryPack,
    formatMemoryLine,
    formatDirectiveLine,
  );

  const skillsSummary = describeSkills(taskSkills);

  const calculatorsText = calculatorsSummary(taskCalculators, oneLine);
  const calculatorRulesText = calculatorRules(taskCalculators, oneLine, noticed.calculatorsFailed);
  const slidePacksText = slidePacksSummary(taskSlidePacks, oneLine);
  const slidePackRulesText = slidePackRules(taskSlidePacks, oneLine);

  const conversationHistorySummary = describeConversationHistory(historyRes);
  const extraReplaySafe = rtCfg?.replay_safe_tools?.length ? new Set(rtCfg.replay_safe_tools) : undefined;
  return {
    roomFilesSummary,
    pinnedMemoriesSummary,
    activeDirectivesSummary,
    memoryDirectorySummary,
    standingCorrectionsItems,
    standingCorrectionsList,
    standingCorrectionsSummary,
    recalledDirectivesSummary,
    recalledMemoriesSummary,
    skillsSummary,
    calculatorsText,
    calculatorRulesText,
    slidePacksText,
    slidePackRulesText,
    conversationHistorySummary,
    extraReplaySafe,
  };
}
