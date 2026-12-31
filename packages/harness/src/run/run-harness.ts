import { agent } from "@conclave/agent-defs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Model, type Api, clampThinkingLevel, type Usage } from "@earendil-works/pi-ai";
import { type ModelRef, createRegistry, type Wake } from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { CoreClient } from "../core/client/client.ts";
import { defaultThinkingForRole } from "../delegation/effort.ts";
import { conclaveExtension } from "../extension/create.ts";
import { modelsInForce } from "../models/in-force.ts";
import { baseModelOf } from "../models/pool.ts";
import { isValidThinkingLevel, type ThinkingLevel } from "../models/thinking.ts";
import { subagentLimit, SubagentSlots, settleSlots } from "../delegation/slots.ts";
import { loadFeatureTools } from "../tools/loading.ts";
import { createFigureCheck } from "./checks/house-figures.ts";
import { settleAnswer } from "./checks/settling.ts";
import { resolveConnectors } from "./connectors.ts";
import { describeRoom } from "./context/describing.ts";
import { fetchRoomContext } from "./context/loading.ts";
import { closeRun } from "./finishing/closing.ts";
import { finishDone } from "./finishing/done.ts";
import { finishFailed } from "./finishing/failed.ts";
import { finishUnsettled } from "./finishing/unsettled.ts";
import { RunInterrupted } from "./interruptions.ts";
import { positiveInt, armAborts, watchTokenBudget } from "./limits.ts";
import type { DelegationConfig } from "./models/delegation-config.ts";
import { createModelPool } from "./models/pool.ts";
import { loadProviderSettings } from "./models/provider-settings.ts";
import { createModelResolvers } from "./models/resolving.ts";
import { thinkingLevelsByRole } from "./models/thinking.ts";
import { openHarness } from "./opening.ts";
import { openRootConversation, submitPrompt } from "./root-conversation.ts";
import type { WritingState, NoticedOnTheWay, RunTimers, RunFlags, RunAnswer } from "./state.ts";
import { createSteering } from "./steering/steering.ts";
import { watchSteers } from "./steering/watching.ts";
import { StreamCoalescer } from "./stream/coalescer.ts";
import { streamConversation } from "./stream/writer.ts";
import { discover } from "./tool-catalog.ts";
import type { RunInput, RunDeps, RunOutcome, TaskUsageSummary } from "./types.ts";
import { summarizeUsage, refuseWhenBudgetSpent, usageRecorderFor } from "./usage.ts";
import { createSubmissionWaiter } from "./waiting.ts";
import { deliverWakes, watchWakes } from "./wakes.ts";

export async function runHarness(input: RunInput, allDeps: RunDeps): Promise<RunOutcome> {
  const activationStartedAt = Date.now();
  const context = BACKGROUND_CONTEXT;
  const task = await allDeps.core.getTask(input.rootTaskId);
  const isWorkflow = task.purpose === "workflow" && !task.result_schema;
  const isBackground = Boolean(task.purpose && task.purpose !== "chat") || Boolean(task.result_schema);
  const resultSchema =
    task.purpose && task.purpose !== "chat" && !isWorkflow ? (task.result_schema ?? undefined) : undefined;
  const progress: WritingState = {};
  const coalescer = new StreamCoalescer((id, ev) => Promise.resolve(allDeps.core.pushStream?.(id, ev)));
  const pushStream: CoreClient["pushStream"] = (id, ev) => {
    if (ev.kind === "activity") progress.pendingWriting = undefined;
    return coalescer.enqueue(id, ev);
  };
  const deps: RunDeps = {
    ...allDeps,
    core: Object.create(allDeps.core, {
      pushStream: { value: isBackground ? undefined : pushStream },
    }) as CoreClient,
  };
  if (input.cancel || task.status === "cancelled" || deps.signal?.aborted) {
    return { kind: "cancelled" };
  }
  const stopIfInterrupted = () => {
    if (deps.interrupted?.aborted) throw new RunInterrupted();
  };
  stopIfInterrupted();
  const def = agent(task.agent_role);
  const dir = join(deps.harnessDir, input.rootTaskId);

  const noticed: NoticedOnTheWay = { sawInit409: false, sawTaskStopped: false, calculatorsFailed: false };

  const roomContextPromise = fetchRoomContext({ input, task, isBackground, deps, noticed });
  const featureToolsPromise = loadFeatureTools(deps.core);

  const providerSettings = await loadProviderSettings(deps);
  if (providerSettings.outcome) return providerSettings.outcome;
  const { rtCfg, activeModels, cfgProvider, effectiveProvider, openRouterSecretPromise } = providerSettings;

  const { connectorMeta, dynamicServers, disabledConnectors, unconnectedServices } = await resolveConnectors(
    task,
    deps,
    rtCfg,
  );

  const [
    { tools, unavailable: unavailableServers },
    openRouterSec,
    [roomFiles, memLoaded, taskSkills, taskCalculators, taskSlidePacks, historyRes],
    featureTools,
  ] = await Promise.all([
    discover(task, deps, isBackground, dynamicServers, disabledConnectors),
    openRouterSecretPromise,
    roomContextPromise,
    featureToolsPromise,
  ]);
  const memoryPack = memLoaded.pack;
  const pinnedMemRes = memoryPack
    ? {
        memories: memoryPack.pinned_room_notes,
        total_count: memoryPack.pinned_room_notes.length,
        truncated: memoryPack.pinned_room_notes.some((m) => Boolean(m.truncated)),
      }
    : (memLoaded.legacyPinned ?? { memories: [], total_count: 0, truncated: false });

  if (noticed.sawInit409) {
    const latest = await deps.core.getTask(task.task_id).catch(() => task);
    if (latest.status !== "running") {
      return { kind: "cancelled" };
    }
  }

  const {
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
  } = describeRoom({
    noticed,
    rtCfg,
    roomFiles,
    taskSkills,
    taskCalculators,
    taskSlidePacks,
    historyRes,
    memoryPack,
    pinnedMemRes,
  });

  if (openRouterSec.error) {
    return { kind: "failed", reason: openRouterSec.error };
  }
  const resolvedOpenRouterKey = openRouterSec.key;

  const cfg = (rtCfg ?? {}) as DelegationConfig;
  const requestedModelId = input.modelId?.trim() || undefined;
  const requestedThinking = isValidThinkingLevel(input.thinkingLevel) ? input.thinkingLevel : undefined;
  const configuredThinking = thinkingLevelsByRole(cfg);
  const enableDynamicReasoning = (
    requestedThinking ? [requestedThinking] : [configuredThinking(def.role), configuredThinking("subagent")]
  ).some((level) => level && level !== "off");

  const inForce =
    activeModels.liveSwitchable && cfgProvider && effectiveProvider !== "conclave-scripted"
      ? modelsInForce(rtCfg)
      : undefined;
  const callable = (id: string): Model<Api> | undefined => {
    if (effectiveProvider === "amazon-bedrock") activeModels.ensureBedrockModel?.(id, baseModelOf(id, rtCfg));
    return (
      (effectiveProvider === "openrouter"
        ? activeModels.ensureOpenRouterModel?.(id, enableDynamicReasoning)
        : undefined) ?? activeModels.models.getModel(effectiveProvider, id)
    );
  };

  const { choice, resolveModelForRole, resolveModelForTier } = createModelResolvers({
    task,
    rtCfg,
    activeModels,
    effectiveProvider,
    requestedModelId,
    enableDynamicReasoning,
    inForce,
    callable,
  });
  const resolveThinkingLevelForRole = (role: string, ref: ModelRef): ThinkingLevel | undefined => {
    const wanted = requestedThinking ?? configuredThinking(role) ?? defaultThinkingForRole(role);
    const modelObj = activeModels.models.getModel(ref.provider, ref.modelId);
    if (!modelObj) return wanted === "off" ? "off" : undefined;
    return clampThinkingLevel(modelObj, wanted) as ThinkingLevel;
  };
  const precheckedRootModel = resolveModelForRole(def.role);

  const { pool, explainFailure } = createModelPool({
    allDeps,
    task,
    rtCfg,
    activeModels,
    effectiveProvider,
    cfg,
    inForce,
    callable,
    resolveModelForTier,
    precheckedRootModel,
  });
  const maxSubagents = subagentLimit(
    positiveInt(cfg.max_concurrent_subagents) ?? deps.maxConcurrentSubagents,
  );

  const stopping = new AbortController();
  const isFauxTestModel = !activeModels.liveSwitchable && Boolean(activeModels.faux);
  const useDeferredDiscovery =
    (!isBackground || isWorkflow) &&
    def.role === "lead" &&
    (deps.toolDiscovery === "deferred" || (deps.toolDiscovery !== "eager" && !isFauxTestModel));
  const resolveInstructionsForRole = (role: string): string => {
    const custom = rtCfg?.system_prompts?.[role];
    if (typeof custom === "string" && custom.trim()) return custom;
    return agent(role).instructions;
  };
  let recordUsage: (key: string, usage: Usage) => Promise<void> = async () => {};
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = turn.then(work);
    turn = mine.catch(() => undefined);
    return mine;
  };
  const mayAsk =
    task.can_ask === true && def.role === "lead" && !task.parent_task_id && !isBackground && !isWorkflow;
  const eagerDiagramTools =
    !isBackground &&
    /\brender_mode=diagram\b|<current_diagram_scene>|\bdiagrams__update\b/.test(input.prompt);
  const conclave = conclaveExtension(tools, {
    core: deps.core,
    bridge: deps.bridge,
    parks: deps.parks,
    steps: deps.steps,
    workflowId: input.workflowId,
    featureTools,
    modelForTier: (tier) => {
      const ref = resolveModelForTier(tier);
      return ref.modelId ? ref : undefined;
    },
    instructionsForRole: resolveInstructionsForRole,
    thinkingLevelForRole: resolveThinkingLevelForRole,
    requestedThinking,
    enabledModels: () => pool,
    isEnabledModel: (id) => pool.some((m) => m.id === id),
    explainFailure,
    maxSubagentTurns: positiveInt(cfg.max_subagent_turns),
    extraReplaySafe,
    disabledToolPatterns: [
      ...new Set([...(rtCfg?.disabled_feature_tools ?? []), ...(task.disabled_feature_tools ?? [])]),
    ],
    dynamicServers,
    connectorMeta,
    deferTools: useDeferredDiscovery,
    roomFilesSummary,
    pinnedMemoriesSummary,
    activeDirectivesSummary,
    memoryDirectorySummary,
    standingCorrectionsSummary,
    standingCorrectionsList,
    recalledDirectivesSummary,
    recalledMemoriesSummary,
    hasAutonomousMemory:
      !isBackground &&
      !resultSchema &&
      Boolean(memoryPack) &&
      memoryPack?.autonomous_memory_enabled !== false,
    hasReadableMemories: Boolean(pinnedMemoriesSummary || memoryPack?.eligible_count),
    skillsSummary,
    calculatorsSummary: calculatorsText,
    calculatorRules: calculatorRulesText,
    hasDiscoverableCalculators: taskCalculators.length > 0 || noticed.calculatorsFailed,
    slidePacksSummary: slidePacksText,
    slidePackRules: slidePackRulesText,
    hasDiscoverableSlidePacks: taskSlidePacks.length > 0,
    eagerDiagramTools,
    conversationHistorySummary,
    earlierThreadMessagesHidden: Boolean(historyRes.earlier_messages_hidden),
    unavailableServers,
    unconnectedServices,
    resultSchema,
    isBackground,
    canAsk: mayAsk,
    nobodyAnswers: isBackground || isWorkflow || task.unattended === true,
    inTurn,
    stopping: stopping.signal,
    recordUsage: (key, usage) => recordUsage(key, usage),
    maxConcurrentSubagents: maxSubagents,
    onTaskStopped: () => {
      noticed.sawTaskStopped = true;
    },
  });
  const registry = createRegistry();
  registry.install(conclave.extension);
  stopIfInterrupted();

  const lease = await deps.leases.acquire(input.rootTaskId, `${input.workflowId}:${randomUUID()}`);
  const renew = setInterval(() => {
    void lease.renew().catch(() => undefined);
    deps.heartbeat?.();
  }, 10000);
  const releaseEarly = async () => {
    clearInterval(renew);
    await lease.release().catch(() => undefined);
  };
  const tokenBudget =
    typeof task.token_budget === "number" && Number.isFinite(task.token_budget) && task.token_budget > 0
      ? task.token_budget
      : null;

  const timers: RunTimers = { quiet: () => {} };

  const onWake = (wake: Wake) => {
    if (!wake.active) timers.quiet();
  };
  const opened = await openHarness({
    input,
    context,
    deps,
    def,
    dir,
    rtCfg,
    activeModels,
    effectiveProvider,
    resolvedOpenRouterKey,
    choice,
    registry,
    lease,
    releaseEarly,
    onWake,
  });
  if (opened.outcome) return opened.outcome;
  const { harness } = opened;
  const run: RunFlags = {
    abortedBySignal: false,
    abortedByBudget: false,
    abortedByTokenBudget: false,
    runSettled: false,
  };

  const captureUsage = async (exceeded = false): Promise<TaskUsageSummary> => {
    const raw = await harness.usage(context).catch(() => undefined);
    return summarizeUsage(raw, activationStartedAt, tokenBudget, exceeded);
  };
  try {
    const refuseWhenBudgetSpentResult = await refuseWhenBudgetSpent({
      context,
      task,
      tokenBudget,
      harness,
      captureUsage,
    });
    if (refuseWhenBudgetSpentResult !== undefined) return refuseWhenBudgetSpentResult;
    const wakeCall = await deliverWakes(input, context, harness);
    const openRootConversationResult = await openRootConversation({
      input,
      context,
      task,
      isWorkflow,
      def,
      rtCfg,
      choice,
      resolveThinkingLevelForRole,
      precheckedRootModel,
      useDeferredDiscovery,
      resolveInstructionsForRole,
      conclave,
      harness,
    });
    if (openRootConversationResult.outcome) return openRootConversationResult.outcome;
    const { rootModel, root } = openRootConversationResult;

    recordUsage = usageRecorderFor(context, root);

    const { nextSeq, enqueueStream } = await streamConversation({
      context,
      task,
      progress,
      deps,
      def,
      harness,
      run,
      root,
    });
    if (input.cancel || deps.signal?.aborted) {
      await root.abort(context, { background: true });
      return { kind: "cancelled" };
    }
    const submission = await submitPrompt({ input, context, task, resultSchema, root });

    const sendBack = createFigureCheck({ context, task, deps, run, root, enqueueStream });

    const { pendingFollowUps, followUps, applySteer } = createSteering({
      context,
      task,
      isWorkflow,
      isBackground,
      deps,
      def,
      inTurn,
      harness,
      run,
      root,
      enqueueStream,
    });
    await watchSteers({ input, task, deps, def, timers, applySteer });

    watchWakes({ input, deps, timers, run, wakeCall });

    armAborts({ input, context, deps, rtCfg, stopping, timers, run, root });

    watchTokenBudget({ context, stopping, tokenBudget, harness, run, root });

    const freeSlots = async (): Promise<boolean> => {
      const slots = await harness.snapshot(SubagentSlots, context);
      if (!slots?.waiting.length) return false;
      return (await root.commit((tx) => settleSlots(tx, maxSubagents), context)) > 0;
    };
    await freeSlots();
    harness.resume();

    const waitFor = createSubmissionWaiter({ context, deps, stopping, timers, harness, run, freeSlots });
    const outcome: RunAnswer = { settled: await waitFor(submission), checkCycle: 0 };
    const stoppedEarly = () =>
      run.abortedBySignal || deps.signal?.aborted || run.abortedByBudget || run.abortedByTokenBudget;

    await settleAnswer({
      context,
      task,
      isBackground,
      resultSchema,
      deps,
      noticed,
      rtCfg,
      activeModels,
      effectiveProvider,
      taskCalculators,
      standingCorrectionsItems,
      precheckedRootModel,
      stopping,
      inTurn,
      harness,
      run,
      root,
      enqueueStream,
      sendBack,
      pendingFollowUps,
      followUps,
      waitFor,
      outcome,
      stoppedEarly,
    });

    run.runSettled = true;
    run.detachCommitObserver?.();
    run.detachCommitObserver = undefined;

    if (run.abortedBySignal || deps.signal?.aborted) {
      return { kind: "cancelled", usage: await captureUsage(false) };
    }
    if (run.abortedByBudget) {
      return {
        kind: "failed",
        reason: "task exceeded its wall-clock budget",
        usage: await captureUsage(false),
      };
    }
    const finishDoneResult = await finishDone({
      input,
      context,
      task,
      resultSchema,
      coalescer,
      deps,
      def,
      noticed,
      harness,
      run,
      captureUsage,
      root,
      nextSeq,
      enqueueStream,
      outcome,
    });
    if (finishDoneResult !== undefined) return finishDoneResult;
    const finishUnsettledResult = await finishUnsettled({
      context,
      coalescer,
      tokenBudget,
      harness,
      run,
      captureUsage,
      root,
      enqueueStream,
      outcome,
    });
    if (finishUnsettledResult !== undefined) return finishUnsettledResult;
    return await finishFailed({ context, explainFailure, harness, captureUsage, rootModel, root, outcome });
  } finally {
    await closeRun({ context, deps, lease, renew, timers, harness, run });
  }
}
