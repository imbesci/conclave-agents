import { join } from "node:path";
import { createRegistry, type Harness } from "@earendil-works/pi-durable";
import { subagentLimit } from "../delegation/slots.ts";
import { createAssignment, taskKind, tokenBudgetOf } from "./assignment.ts";
import { answerPrompt } from "./answering.ts";
import { gatherForRun } from "./context/gathering.ts";
import {
  createExtension,
  discoversToolsOnDemand,
  instructionsByRole,
  type UsageRecorder,
} from "./extension-setup.ts";
import { closeRun } from "./finishing/closing.ts";
import { RunInterrupted } from "./interruptions.ts";
import { holdLease } from "./lease.ts";
import { positiveInt } from "./limits.ts";
import { chooseModels } from "./models/choosing.ts";
import { openHarness } from "./opening.ts";
import type { OpenRun, RunFlags, RunTimers } from "./state.ts";
import { withCoalescedStream } from "./stream/streaming-core.ts";
import { createTurnQueue } from "./turns.ts";
import type { RunDeps, RunInput, RunOutcome } from "./types.ts";
import { usageCapture } from "./usage.ts";

function stopIfInterrupted(deps: RunDeps) {
  if (deps.interrupted?.aborted) throw new RunInterrupted();
}

export async function runHarness(input: RunInput, allDeps: RunDeps): Promise<RunOutcome> {
  const startedAt = Date.now();
  const task = await allDeps.core.getTask(input.rootTaskId);
  const kind = taskKind(task);
  const { deps, coalescer, progress } = withCoalescedStream(allDeps, kind.isBackground);
  if (input.cancel || task.status === "cancelled" || deps.signal?.aborted) return { kind: "cancelled" };
  stopIfInterrupted(deps);

  const assignment = createAssignment(input, task, kind, deps);
  const { context, def } = assignment;
  const { gathered, outcome: refused } = await gatherForRun(assignment);
  if (refused) return refused;
  const { rtCfg, activeModels, effectiveProvider, taskCalculators, room } = gathered;

  const models = chooseModels(assignment, gathered, allDeps.core);
  const { choice, precheckedRootModel, explainFailure } = models;
  const maxSubagents = subagentLimit(
    positiveInt(models.cfg.max_concurrent_subagents) ?? deps.maxConcurrentSubagents,
  );
  const stopping = new AbortController();
  const inTurn = createTurnQueue();
  const recorder: UsageRecorder = { record: async () => {} };
  const conclave = createExtension({
    assignment,
    gathered,
    models,
    recorder,
    inTurn,
    stopping,
    maxSubagents,
  });
  const registry = createRegistry();
  registry.install(conclave.extension);
  stopIfInterrupted(deps);

  const { lease, renew, releaseEarly } = await holdLease(input, deps);
  const timers: RunTimers = { quiet: () => {} };
  const opened = await openHarness({
    input,
    context,
    deps,
    def,
    dir: join(deps.harnessDir, input.rootTaskId),
    rtCfg,
    activeModels,
    effectiveProvider,
    resolvedOpenRouterKey: gathered.openRouterKey,
    choice,
    registry,
    lease,
    releaseEarly,
    onWake: (wake) => {
      if (!wake.active) timers.quiet();
    },
  });
  if (opened.outcome) return opened.outcome;

  const harness: Harness = opened.harness;
  const tokenBudget = tokenBudgetOf(task);
  const run: RunFlags = {
    abortedBySignal: false,
    abortedByBudget: false,
    abortedByTokenBudget: false,
    runSettled: false,
  };
  const openRun: OpenRun = {
    ...assignment,
    rtCfg,
    activeModels,
    effectiveProvider,
    precheckedRootModel,
    explainFailure,
    taskCalculators,
    standingCorrectionsItems: room.standingCorrectionsItems,
    tokenBudget,
    maxSubagents,
    coalescer,
    progress,
    stopping,
    inTurn,
    timers,
    run,
    harness,
    captureUsage: usageCapture({ harness, context, startedAt, tokenBudget }),
  };
  try {
    return await answerPrompt(openRun, {
      choice,
      conclave,
      recorder,
      resolveThinkingLevelForRole: models.resolveThinkingLevelForRole,
      resolveInstructionsForRole: instructionsByRole(gathered),
      useDeferredDiscovery: discoversToolsOnDemand(assignment, gathered),
    });
  } finally {
    await closeRun({ context, deps, lease, renew, timers, harness, run });
  }
}
