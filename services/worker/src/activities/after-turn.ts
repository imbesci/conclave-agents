import {
  type SessionTitleInput,
  type SessionTitleOutcome,
  generateSessionTitle,
  type MemoryExtractInput,
  type MemoryExtractOutcome,
  extractTurnMemories,
} from "@conclave/harness";
import { Context } from "@temporalio/activity";
import { need } from "./dependencies.ts";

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
      extractCtx = await core.getMemoryExtractContext(input.rootTaskId, 5000).catch(() => undefined);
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
