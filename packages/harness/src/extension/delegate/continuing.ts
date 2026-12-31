import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, TaskId } from "@earendil-works/pi-durable";
import { CoreHttpError } from "../../core/errors.ts";
import { ConclaveSubagents } from "../../delegation/subagents.ts";
import type { Deps } from "../dependencies.ts";
import { clipLog } from "../steps/summaries.ts";
import type { DelegateCheckpoint, DelegateProgress, DelegateChild } from "./types.ts";

export async function reopenSubagent({
  deps,
  api,
  context,
  delegateId,
  progress,
  followUp,
  refuse,
  child,
}: {
  deps: Deps;
  api: ToolExecutionApi<JsonValue, DelegateCheckpoint>;
  context: Context;
  delegateId: string;
  progress: DelegateProgress;
  followUp: string | undefined;
  refuse: (
    error: string,
    advice: string,
  ) => Promise<{ output: { type: "text"; text: string }[]; isError: boolean }>;
  child: DelegateChild | undefined;
}) {
  if (followUp) {
    progress.childTaskId = followUp;
    const free = await api.commit(async (tx) => {
      const { byTask } = await tx.doc(ConclaveSubagents, api.conversationId);
      const last = byTask[followUp]!;
      if (last.delegateId !== delegateId) {
        const status = (await tx.task(Number(last.delegateId) as TaskId))?.state.status;
        if (status && status !== "terminal" && status !== "completing") return false;
        last.delegateId = delegateId;
      }
      return true;
    }, context);
    if (!free) {
      return {
        outcome: await refuse(
          "This subagent is already at work on another follow-up.",
          "Wait for that one, or start a new subagent.",
        ),
      };
    }
    try {
      const task = await deps.core.reopenTask(followUp);
      child = { taskId: task.task_id, scope: task.scope ?? [] };
    } catch (err) {
      if (!(err instanceof CoreHttpError) || err.status >= 500) throw err;
      return {
        outcome: await refuse(
          `This subagent can't go on: ${clipLog(err.message, 200)}.`,
          "Start a new one, and give it what it needs from the first one's answer and files.",
        ),
      };
    }
  }
  return { child };
}
