import {
  type RunInput,
  type RunOutcome,
  withDomainContext,
  runHarness,
  ServerUnavailable,
  CoreHttpError,
  type CoreClient,
  extractTurnMemories,
} from "@conclave/harness";
import { heartbeat, Context, ApplicationFailure } from "@temporalio/activity";
import { need, log } from "./dependencies.ts";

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
export async function orStop<T>(call: Promise<T>): Promise<T> {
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
        const ctx = await core.getMemoryExtractContext(rootTaskId, 5000).catch(() => undefined);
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
            { core, models, timeoutMs: 12000 },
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
