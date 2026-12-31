import { type Delegation, refuseDelegation } from "./delegation.ts";
import type { TaskId } from "@earendil-works/pi-durable";
import { CoreHttpError } from "../../core/errors.ts";
import { ConclaveSubagents } from "../../delegation/subagents.ts";
import { clipLog } from "../steps/summaries.ts";
import type { DelegateChild } from "./types.ts";

export async function reopenSubagent(delegation: Delegation, child: DelegateChild | undefined) {
  const { deps, api, context, delegateId, progress, followUp } = delegation;
  if (!followUp) return { child };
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
      outcome: await refuseDelegation(
        delegation,
        "This subagent is already at work on another follow-up.",
        "Wait for that one, or start a new subagent.",
      ),
    };
  }
  try {
    const task = await deps.core.reopenTask(followUp);
    return { child: { taskId: task.task_id, scope: task.scope ?? [] } };
  } catch (err) {
    if (!(err instanceof CoreHttpError) || err.status >= 500) throw err;
    return {
      outcome: await refuseDelegation(
        delegation,
        `This subagent can't go on: ${clipLog(err.message, 200)}.`,
        "Start a new one, and give it what it needs from the first one's answer and files.",
      ),
    };
  }
}
