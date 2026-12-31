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
  roomFiles:
    | never[]
    | {
        artifact_id: string;
        name: string;
        kind: string;
        size_bytes: number | null;
        page_count: number | null;
        uploaded_by: string | null;
        meta?: Record<string, unknown>;
        text_state?: string;
        notice?: string;
      }[];
  taskSkills:
    | never[]
    | {
        skill_id: string;
        slug: string;
        scope: string;
        kind: string;
        name: string;
        description: string;
        preferred_role: string;
        tags: string[];
      }[];
  taskCalculators: TaskCalculatorCatalogItem[];
  taskSlidePacks: TaskSlidePackCatalogItem[];
  historyRes:
    | {
        turns: {
          message_id: string;
          role: "user" | "assistant";
          author: string;
          author_name: string;
          text: string;
          created_at: string;
          trusted_requester?: boolean;
          is_steer?: boolean;
          to_people?: boolean;
        }[];
        truncated: boolean;
        earlier_messages_hidden?: boolean;
      }
    | { turns: never[]; truncated: boolean; earlier_messages_hidden: boolean };
  memoryPack: TaskMemoryContextPack | undefined;
  pinnedMemRes: {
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
  };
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
