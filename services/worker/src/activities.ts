import { ApplicationFailure, Context, heartbeat } from "@temporalio/activity";
import {
  type CalculatorPromotionRecord,
  type CoreClient,
  CoreHttpError,
  createLogger,
  extractTurnMemories,
  type FeatureRequestRecord,
  generateSessionTitle,
  type MemoryChangeRequestRecord,
  type MemoryExtractInput,
  type MemoryExtractOutcome,
  type PlaybookTriggerResult,
  type RunDeps,
  type RunInput,
  type RunOutcome,
  runHarness,
  ServerUnavailable,
  type SessionTitleInput,
  type SessionTitleOutcome,
  withDomainContext,
} from "@conclave/harness";

const log = createLogger("conclave.agents.activities");

let deps: RunDeps | undefined;

export function configureActivities(d: RunDeps): void {
  deps = d;
}

function need(): RunDeps {
  if (!deps) throw new Error("activities used before configureActivities()");
  return deps;
}

export async function triggerPlaybookRun(input: {
  playbookId: string;
  triggerKind?: "scheduled" | "manual";
  triggeredBy?: string;
  spaceId?: string;
  input?: string;
  idempotencyKey?: string;
}): Promise<PlaybookTriggerResult> {
  const { core } = need();
  try {
    return await core.triggerPlaybook(input.playbookId, {
      triggerKind: input.triggerKind ?? "scheduled",
      triggeredBy: input.triggeredBy,
      spaceId: input.spaceId,
      input: input.input,
      idempotencyKey: input.idempotencyKey,
    });
  } catch (err) {
    if (err instanceof CoreHttpError && [400, 403, 404].includes(err.status)) {
      throw ApplicationFailure.nonRetryable(err.message, "CoreHttpError", [err.status, err.detail]);
    }
    throw err;
  }
}

const SERVER_WAIT_ATTEMPTS = 10;

export async function activate(input: RunInput): Promise<RunOutcome> {
  heartbeat();
  const ctx = Context.current();
  const workflowId = ctx.info.workflowExecution?.workflowId;
  return withDomainContext(
    { task_id: input.rootTaskId, root_task_id: input.rootTaskId, workflow_id: workflowId },
    async () => {
      const cancelled = new AbortController();
      const interrupted = new AbortController();
      const onSignal = () => {
        const reason: unknown = ctx.cancellationSignal.reason;
        const asked =
          ctx.cancellationDetails?.cancelRequested ||
          (reason instanceof Error && reason.message === "CANCELLED");
        (asked ? cancelled : interrupted).abort(reason);
      };
      if (ctx.cancellationSignal.aborted) onSignal();
      else ctx.cancellationSignal.addEventListener("abort", onSignal, { once: true });
      try {
        return await runHarness(input, {
          ...need(),
          heartbeat: () => heartbeat(),
          signal: cancelled.signal,
          interrupted: interrupted.signal,
          allowPartialServers: ctx.info.attempt >= SERVER_WAIT_ATTEMPTS,
          skipFinalTaskCheck: true,
        });
      } catch (err) {
        if (err instanceof ServerUnavailable && ctx.info.attempt >= SERVER_WAIT_ATTEMPTS) {
          log.error("giving up on a run after repeated ServerUnavailable", {
            event: "activity.activate.gave_up",
            error: err,
          });
          return {
            kind: "failed",
            reason: "one of the data services it needs can't be reached right now. Please ask again later",
          };
        }
        throw err;
      }
    },
  );
}

function isFinal(err: unknown): err is CoreHttpError {
  return (
    err instanceof CoreHttpError &&
    err.status >= 400 &&
    err.status < 500 &&
    ![401, 408, 425, 429].includes(err.status)
  );
}

async function orStop<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (err) {
    if (isFinal(err))
      throw ApplicationFailure.nonRetryable(err.message, "CoreHttpError", [err.status, err.detail]);
    throw err;
  }
}

function storable<T>(value: T): T {
  if (typeof value === "string") {
    return value.replace(/\0/g, "").replace(/\p{Surrogate}/gu, "\ufffd") as T;
  }
  if (Array.isArray(value)) return value.map(storable) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [storable(k), storable(v)])) as T;
  }
  return value;
}

async function setStatus(
  core: CoreClient,
  taskId: string,
  status: "cancelled" | "failed",
  usage?: Record<string, unknown>,
): Promise<void> {
  try {
    await core.setStatus(taskId, status, usage);
  } catch (err) {
    if (!isFinal(err)) throw err;
  }
}

export async function finish(rootTaskId: string, outcome: RunOutcome): Promise<void> {
  return withDomainContext({ task_id: rootTaskId, root_task_id: rootTaskId }, async () => {
    const { core } = need();
    const usage = "usage" in outcome ? outcome.usage : undefined;
    if (outcome.kind === "cancelled") {
      await setStatus(core, rootTaskId, "cancelled", usage);
      return;
    }
    const current = await orStop(core.getTask(rootTaskId));
    if (current.status !== "running") {
      if (usage && (current.status === "cancelled" || current.status === "failed")) {
        await setStatus(core, rootTaskId, current.status, usage);
      }
      return;
    }
    if (!current.purpose) throw new Error("core did not say what this run was for");
    if (current.purpose !== "chat" && current.purpose !== "workflow") {
      await orStop(
        core.submitResult(
          rootTaskId,
          outcome.kind === "done"
            ? outcome.result === undefined
              ? { error: "the agent finished without submitting a result" }
              : { result: storable(outcome.result) }
            : { error: storable(outcome.kind === "failed" ? outcome.reason : "the run ended early") },
          usage,
        ),
      );
      return;
    }
    const author = `agent:${current.agent_role || "lead"}`;
    if (outcome.kind === "done") {
      await orStop(
        core.deliver(
          rootTaskId,
          {
            text: storable(outcome.text),
            artifacts: outcome.artifacts,
            ...(outcome.correctionWarnings?.length
              ? { correction_warnings: storable(outcome.correctionWarnings) }
              : {}),
          },
          author,
          false,
          usage,
        ),
      );
      const { models } = need();
      if (current.purpose === "chat" && !current.requested_by.startsWith("svc:") && models.liveSwitchable) {
        const ctx = await core.getMemoryExtractContext(rootTaskId, 5_000).catch(() => undefined);
        if (ctx?.eligible) {
          await extractTurnMemories(
            {
              rootTaskId,
              userText: ctx.prompt,
              ...(ctx.message_id ? { sourceMessageId: ctx.message_id } : {}),
              steers: ctx.steers.map((s) => ({
                ...(s.steer_id ? { steerId: s.steer_id } : {}),
                ...(s.message_id ? { messageId: s.message_id } : {}),
                text: s.text,
              })),
              extractKey: `finish:${rootTaskId}`,
            },
            { core, models, timeoutMs: 12_000 },
          ).catch(() => undefined);
        }
      }
    } else if (outcome.kind === "failed") {
      try {
        await core.deliver(
          rootTaskId,
          { text: storable(`I couldn't finish this: ${outcome.reason}.`) },
          author,
          true,
          usage,
        );
      } catch (err) {
        if (!isFinal(err)) throw err;
      }
      await setStatus(core, rootTaskId, "failed", usage);
    }
  });
}

export async function tendJob(kind: string, id: string): Promise<{ again_in: number | null }> {
  const { core } = need();
  return orStop(core.tend(kind, id));
}

export async function getFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
  const { core } = need();
  return orStop(core.getFeatureRequest(requestId));
}

export async function notifyFeatureStage(
  requestId: string,
  reminder = false,
): Promise<{ notified: string[] }> {
  const { core } = need();
  return orStop(core.notifyFeatureRequest(requestId, reminder));
}

export async function applyFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
  const { core } = need();
  return orStop(core.applyFeatureRequest(requestId));
}

export async function revertFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
  const { core } = need();
  return orStop(core.revertFeatureRequest(requestId));
}

export async function expireFeatureRequest(requestId: string): Promise<FeatureRequestRecord> {
  const { core } = need();
  return orStop(core.expireFeatureRequest(requestId));
}

export async function getCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
  const { core } = need();
  return orStop(core.getCalculatorPromotion(requestId));
}

export async function notifyCalculatorPromotionStage(
  requestId: string,
  reminder = false,
): Promise<{ notified: string[] }> {
  const { core } = need();
  return orStop(core.notifyCalculatorPromotion(requestId, reminder));
}

export async function applyCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
  const { core } = need();
  return orStop(core.applyCalculatorPromotion(requestId));
}

export async function expireCalculatorPromotion(requestId: string): Promise<CalculatorPromotionRecord> {
  const { core } = need();
  return orStop(core.expireCalculatorPromotion(requestId));
}

export async function getMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
  const { core } = need();
  return orStop(core.getMemoryChangeRequest(requestId));
}

export async function notifyMemoryChangeStage(
  requestId: string,
  reminder = false,
): Promise<{ notified: string[] }> {
  const { core } = need();
  return orStop(core.notifyMemoryChangeRequest(requestId, reminder));
}

export async function applyMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
  const { core } = need();
  return orStop(core.applyMemoryChangeRequest(requestId));
}

export async function expireMemoryChangeRequest(requestId: string): Promise<MemoryChangeRequestRecord> {
  const { core } = need();
  return orStop(core.expireMemoryChangeRequest(requestId));
}

export async function titleSession(input: SessionTitleInput): Promise<SessionTitleOutcome> {
  const { core, models } = need();
  const ctx = Context.current();
  return generateSessionTitle(input, {
    core,
    models,
    signal: ctx.cancellationSignal,
  });
}

export async function extractTurnMemory(input: MemoryExtractInput): Promise<MemoryExtractOutcome> {
  const { core, models } = need();
  if (!models.liveSwitchable) {
    return { status: "skipped", reason: "non_live_worker" };
  }
  const ctx = Context.current();
  try {
    const task = await core.getTask(input.rootTaskId);
    if ((task.purpose || "chat") !== "chat" || task.requested_by.startsWith("svc:")) {
      return { status: "skipped", reason: "not_interactive_chat" };
    }
  } catch {
    return { status: "skipped", reason: "task_unavailable" };
  }
  let effectiveInput: MemoryExtractInput = input;
  if (!input.steerId) {
    let extractCtx: Awaited<ReturnType<typeof core.getMemoryExtractContext>> | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (ctx.cancellationSignal.aborted) {
        return { status: "skipped", reason: "cancelled" };
      }
      extractCtx = await core.getMemoryExtractContext(input.rootTaskId, 5_000).catch(() => undefined);
      if (extractCtx?.eligible && extractCtx.prompt.trim()) break;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!extractCtx?.eligible || !extractCtx.prompt.trim()) {
      return { status: "skipped", reason: "no_eligible_prompt_message" };
    }
    effectiveInput = {
      rootTaskId: input.rootTaskId,
      userText: extractCtx.prompt,
      ...(extractCtx.message_id ? { sourceMessageId: extractCtx.message_id } : {}),
      ...(input.extractKey ? { extractKey: input.extractKey } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
    };
  }
  return extractTurnMemories(effectiveInput, {
    core,
    models,
    signal: ctx.cancellationSignal,
  });
}
