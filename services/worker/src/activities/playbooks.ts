import { type PlaybookTriggerResult, CoreHttpError } from "@conclave/harness";
import { ApplicationFailure } from "@temporalio/activity";
import { need } from "./dependencies.ts";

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
