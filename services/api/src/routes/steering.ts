import { isTaskSteerable, answerWithMessage, CoreHttpError } from "@conclave/harness";
import { startMemoryExtract, steer } from "@conclave/worker";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Deps } from "../http/dependencies.ts";
import { json, send } from "../http/json.ts";
import { wakeAnswered } from "../loops/waking.ts";

export async function steerTask(
  deps: Deps,
  req: IncomingMessage,
  res: ServerResponse<IncomingMessage> & { req: IncomingMessage },
  parts: string[],
) {
  const taskId = parts[2]!;
  let b: any;
  try {
    b = await json(req);
  } catch {
    return send(res, 400, { detail: "invalid JSON body" });
  }
  const text = String(b.text ?? "").trim();
  const author = String(b.author ?? "").trim();
  if (!text || !author) return send(res, 400, { detail: "author and text are required" });
  const rawMode = String(b.mode ?? "steer").trim();
  if (rawMode !== "steer" && rawMode !== "follow_up") {
    return send(res, 400, { detail: "mode must be 'steer' or 'follow_up'" });
  }
  const mode: "steer" | "follow_up" = rawMode;
  const currentTask = await deps.core.getTask(taskId).catch(() => undefined);
  if (currentTask && currentTask.status !== "running") {
    return send(res, 409, { detail: `cannot steer task in status ${currentTask.status}` });
  }
  if (currentTask && !isTaskSteerable(currentTask)) {
    return send(res, 409, { detail: "this background run does not accept steer messages" });
  }
  const steerId = `st_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const { closed, taken } =
    currentTask?.can_ask === undefined
      ? { closed: false, taken: false }
      : await answerWithMessage(deps.core, taskId, author, text).catch(() => ({
          closed: false,
          taken: false,
        }));
  let screened: { allowed: boolean; label_ids?: number[]; message_id?: string; untrusted?: boolean } = {
    allowed: true,
  };
  if (!taken) {
    try {
      screened = await deps.core.screenSteer(taskId, author, text, mode, steerId);
    } catch (err) {
      if (err instanceof CoreHttpError && err.status >= 400 && err.status < 500) {
        return send(res, err.status, { detail: err.detail });
      }
      return send(res, 503, { detail: "could not verify message permissions right now" });
    }
    if (!screened.untrusted) {
      void startMemoryExtract(
        deps.temporal,
        {
          rootTaskId: taskId,
          userText: text,
          steerId,
          extractKey: `steer:${steerId}`,
          ...(screened.message_id ? { sourceMessageId: screened.message_id } : {}),
        },
        steerId,
      ).catch(() => undefined);
    }
  }
  const record = deps.steers
    ? await deps.steers.addSteer({
        steerId,
        rootTaskId: taskId,
        author,
        text,
        mode,
        applied: taken,
      })
    : { steerId, rootTaskId: taskId, author, text, mode, applied: taken };
  void deps.core
    .pushStream(taskId, {
      kind: "steer",
      steer_id: record.steerId,
      author: record.author,
      text: record.text,
      mode,
      applied: taken,
    })
    .catch(() => undefined);
  if (!taken) await steer(deps.temporal, taskId, { steerId, author, text, mode }).catch(() => undefined);
  if (closed) await wakeAnswered(deps.core, deps.temporal, deps.parks).catch(() => undefined);
  return send(res, 202, {
    steered: true,
    steer: record,
    ...(closed ? { answered_question: true } : {}),
  });
}
