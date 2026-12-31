import { toolMatches } from "@conclave/agent-defs";
import { type CoreClient } from "../../core/client/client.ts";
import { CoreHttpError } from "../../core/errors.ts";
import { type TaskRecord } from "../../core/records/tasks.ts";
import {
  type TaskCalculatorCatalogItem,
  type TaskSlidePackCatalogItem,
} from "../../core/records/calculators.ts";
import { type TaskMemoryContextPack } from "../../core/records/memory.ts";
import { runLog } from "../log.ts";
import type { NoticedOnTheWay } from "../state.ts";
import type { RunInput, RunDeps } from "../types.ts";

export function fetchRoomContext({
  input,
  task,
  isBackground,
  deps,
  noticed,
}: {
  input: RunInput;
  task: TaskRecord;
  isBackground: boolean;
  deps: RunDeps;
  noticed: NoticedOnTheWay;
}) {
  const handleInitErr =
    <T>(label: string, fallback: T) =>
    (err: unknown): T => {
      if (err instanceof CoreHttpError && err.status === 409) {
        noticed.sawInit409 = true;
        return fallback;
      }
      if (!(err instanceof CoreHttpError && err.status === 404)) {
        runLog.warn(`failed to fetch ${label}`, {
          event: "harness.init_fetch_failed",
          fields: { label, task_id: task.task_id },
          error: err,
        });
      }
      return fallback;
    };

  const inScope = (tool: string): boolean => (task.scope ?? []).some((p) => toolMatches(p, tool));
  const wantRoomFiles = !isBackground || inScope("room_files.search") || inScope("room_files.read");
  const wantMemories = !isBackground || inScope("memory.read");
  const wantSkills = !isBackground || inScope("skills.load");
  const wantCalculators =
    (!isBackground || inScope("scenarios.list") || inScope("scenarios.run")) &&
    (inScope("scenarios.list") || inScope("scenarios.run"));
  const wantSlidePacks =
    inScope("sandbox.office_create") ||
    inScope("sandbox.office_slide_packs") ||
    inScope("sandbox.office_slide_pack_inspect");
  const wantHistory = !isBackground;

  const loadCalculators = async (): Promise<TaskCalculatorCatalogItem[]> => {
    try {
      return await deps.core.listTaskCalculators(task.task_id);
    } catch (err) {
      if (err instanceof CoreHttpError && err.status < 500) throw err;
      await new Promise((r) => setTimeout(r, 400));
      return deps.core.listTaskCalculators(task.task_id);
    }
  };

  const loadMemoryContext = async (): Promise<{
    pack?: TaskMemoryContextPack;
    legacyPinned?: Awaited<ReturnType<CoreClient["listTaskMemories"]>>;
  }> => {
    if (!wantMemories) return {};
    if (deps.core.getTaskMemoryContext) {
      try {
        const pack = await deps.core.getTaskMemoryContext(task.task_id, input.prompt);
        return { pack };
      } catch (err) {
        if (err instanceof CoreHttpError && err.status === 404) {
        } else {
          handleInitErr("memory-context", undefined)(err);
          return {};
        }
      }
    }
    const legacyPinned = await deps.core
      .listTaskMemories?.(task.task_id, 10)
      .catch(handleInitErr("memories", { memories: [], total_count: 0, truncated: false }));
    return { legacyPinned };
  };

  const roomContextPromise = Promise.all([
    (wantRoomFiles ? deps.core.listRoomFiles(task.task_id) : undefined)?.catch(
      handleInitErr("room-files", []),
    ) ?? Promise.resolve([]),
    loadMemoryContext(),
    (wantSkills ? deps.core.listTaskSkills?.(task.task_id) : undefined)?.catch(handleInitErr("skills", [])) ??
      Promise.resolve([]),
    (wantCalculators ? loadCalculators() : undefined)?.catch((err) => {
      noticed.calculatorsFailed = !(
        err instanceof CoreHttpError &&
        (err.status === 404 || err.status === 409)
      );
      return handleInitErr<TaskCalculatorCatalogItem[]>("calculators", [])(err);
    }) ?? Promise.resolve([]),
    (wantSlidePacks ? deps.core.listTaskSlidePacks?.(task.task_id) : undefined)?.catch(
      handleInitErr<TaskSlidePackCatalogItem[]>("slide-packs", []),
    ) ?? Promise.resolve([]),
    (wantHistory ? deps.core.listTaskHistory?.(task.task_id, 24) : undefined)?.catch(
      handleInitErr("history", { turns: [], truncated: false, earlier_messages_hidden: false }),
    ) ?? Promise.resolve({ turns: [], truncated: false, earlier_messages_hidden: false }),
  ]);
  return roomContextPromise;
}
