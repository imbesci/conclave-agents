import { hook, CompactionTask, AgentDoc, GenerationTask, LiveDoc } from "@earendil-works/pi-durable";
import { summarizeHistory } from "../../compaction/history.ts";
import { missingDeliverables } from "../../delegation/deliverables.ts";
import type { Deps } from "../dependencies.ts";
import { reorderSystemSectionsForCache, splitSystemPromptCacheBlocks } from "../prompt/cache-order.ts";
import { FINAL_TURN_NOTICE, WRAP_UP_NOTICE, turnsLeftNotice, withNotice } from "../prompt/notices.ts";
import { pruneToolImages } from "../prompt/tool-images.ts";
import { clipLog } from "../steps/summaries.ts";
import { ConclaveTask, ConclaveSeen } from "../task-documents.ts";

export function createHooks(deps: Deps) {
  const compactionHook = hook(CompactionTask, {
    async beforeCompact(compaction, api, context) {
      const agentState = await api.snapshot(AgentDoc, api.conversationId, context);
      const ref = agentState?.model;
      if (!ref || ref.provider === "conclave-scripted" || ref.provider === "faux") {
        return undefined;
      }
      const primaryModel = api.models.getModel(ref.provider, ref.modelId);
      if (!primaryModel) return undefined;
      const specRef = deps.modelForTier?.("specialist");
      const specialistModel =
        specRef && specRef.provider !== "conclave-scripted" && specRef.provider !== "faux"
          ? api.models.getModel(specRef.provider, specRef.modelId)
          : undefined;
      const model = specialistModel ?? primaryModel;
      const fallbackModel =
        specialistModel &&
        (specialistModel.provider !== primaryModel.provider || specialistModel.id !== primaryModel.id)
          ? primaryModel
          : undefined;
      const task = await api.snapshot(ConclaveTask, api.conversationId, context);
      let liveCorrections = deps.standingCorrectionsList;
      if (task?.taskId && deps.core.listTaskCorrections) {
        const fetched = await deps.core.listTaskCorrections(task.taskId).catch(() => undefined);
        if (fetched?.corrections) {
          liveCorrections = fetched.corrections.map(
            (c) => `[${c.memory_id}] ${clipLog(c.body.replace(/[\r\n\t]+/g, " "), 600)}`,
          );
        }
      }
      try {
        const summary = await summarizeHistory(compaction.messages, {
          models: api.models,
          model,
          ...(fallbackModel ? { fallbackModel } : {}),
          reduceModel: primaryModel,
          now: api.now(),
          ...(compaction.instructions ? { focus: compaction.instructions } : {}),
          ...(liveCorrections?.length ? { standingCorrections: liveCorrections } : {}),
          ...(deps.stopping ? { signal: deps.stopping } : {}),
          ...(deps.recordUsage ? { onUsage: deps.recordUsage } : {}),
          telemetry: context.telemetry,
        });
        if (summary) return { kind: "summary" as const, summary };
      } catch {}
      return undefined;
    },
  });

  const wrapUpHook = hook(GenerationTask, {
    async beforeRequest(request, api, context) {
      const reordered = reorderSystemSectionsForCache(request.messages);
      const pruned = pruneToolImages(reordered.messages);
      const baseMessages = pruned.messages;
      const changed = reordered.changed || pruned.changed;
      const task = await api.snapshot(ConclaveTask, api.conversationId, context);
      if (!task?.delegateTaskId) return changed ? { messages: baseMessages } : undefined;
      const maxTurns = (await api.snapshot(AgentDoc, api.conversationId, context))?.maxTurns;
      const turns = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.turns;
      if (typeof maxTurns !== "number" || maxTurns < 3 || typeof turns !== "number") {
        return changed ? { messages: baseMessages } : undefined;
      }
      const wrapUp = turns >= maxTurns - 2;
      const early =
        task.deliverables?.length &&
        turns > 0 &&
        (turns === Math.floor((maxTurns * 2) / 3) || turns === maxTurns - 4);
      if (!wrapUp && !early) return changed ? { messages: baseMessages } : undefined;
      const files = task.deliverables?.length
        ? (await api.snapshot(ConclaveSeen, api.conversationId, context))?.files
        : undefined;
      const missing = missingDeliverables(task.deliverables, files);
      if (!wrapUp && !missing.length) return changed ? { messages: baseMessages } : undefined;
      const final = turns >= maxTurns - 1;
      const told = final ? FINAL_TURN_NOTICE : wrapUp ? WRAP_UP_NOTICE : turnsLeftNotice(maxTurns - turns);
      const left = !missing.length
        ? ""
        : final
          ? ` Not exported: ${missing.join(", ")}. Any of these that you saved under that name in your work folder is exported for you.`
          : ` Not exported yet: ${missing.join(", ")}. Export a complete version of each now${wrapUp ? "" : ", then improve it if turns are left"}.`;
      return { messages: withNotice(baseMessages, told + left, api.now()) };
    },
    beforeProviderRequest(req) {
      const next = splitSystemPromptCacheBlocks(req.payload);
      return next === undefined ? undefined : { payload: next };
    },
  });
  return { compactionHook, wrapUpHook };
}
