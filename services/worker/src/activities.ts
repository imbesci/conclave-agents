import { ApplicationFailure, Context, heartbeat } from "@temporalio/activity";
import {
  CoreHttpError,
  type PlaybookTriggerResult,
  type RunDeps,
  type RunInput,
  type RunOutcome,
  runHarness,
} from "@conclave/harness";

let deps: RunDeps | undefined;

export function configureActivities(d: RunDeps): void {
  deps = d;
}

function need(): RunDeps {
  if (!deps) throw new Error("activities used before configureActivities()");
  return deps;
}

/** Create a tracked playbook_run + read-only scheduled core task right when a Temporal Schedule fires. */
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
      throw ApplicationFailure.nonRetryable(
        err.message,
        "CoreHttpError",
        [err.status, err.detail],
      );
    }
    throw err;
  }
}

/** One activation of the task's harness. Heartbeats keep the attempt alive; cancellation aborts promptly. */
export async function activate(input: RunInput): Promise<RunOutcome> {
  heartbeat();
  const signal = Context.current().cancellationSignal;
  return runHarness(input, { ...need(), heartbeat: () => heartbeat(), signal });
}

/** Post the result to the space (core runs the flow check), or record why there is none. Never delivers cancelled work. */
export async function finish(rootTaskId: string, outcome: RunOutcome): Promise<void> {
  const { core } = need();
  const usage = "usage" in outcome ? outcome.usage : undefined;
  if (outcome.kind === "cancelled") {
    await core.setStatus(rootTaskId, "cancelled", usage).catch(() => undefined);
    return;
  }
  const current = await core.getTask(rootTaskId).catch(() => undefined);
  if (current && current.status !== "running") {
    // Task was cancelled or revoked while finishing; discard its output without delivering.
    return;
  }
  if (current?.purpose && current.purpose !== "chat") {
    // Background run: the feature that asked gets the result or the reason. Nothing is posted in the room.
    await core.submitResult(
      rootTaskId,
      outcome.kind === "done"
        ? outcome.result === undefined
          ? { error: "the agent finished without submitting a result" }
          : { result: outcome.result }
        : { error: outcome.kind === "failed" ? outcome.reason : "the run ended early" },
      usage,
    );
    return;
  }
  const author = `agent:${current?.agent_role || "lead"}`;
  if (outcome.kind === "done") {
    await core.deliver(
      rootTaskId,
      { text: outcome.text, artifacts: outcome.artifacts },
      author,
      false,
      usage,
    );
  } else if (outcome.kind === "failed") {
    // Pass failed=true so core marks task & playbook_run as 'failed' without computing a diff or firing false alerts (H2).
    await core
      .deliver(
        rootTaskId,
        { text: `I couldn't finish this: ${outcome.reason}.` },
        author,
        true,
        usage,
      )
      .catch(() => undefined);
    await core.setStatus(rootTaskId, "failed", usage).catch(() => undefined);
  }
}
