import { state, cancel } from "@conclave/worker";
import { WorkflowNotFoundError } from "@temporalio/client";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Deps } from "../http/dependencies.ts";
import { json, send } from "../http/json.ts";

export async function answerRunRoutes({
  deps,
  req,
  res,
  url,
  parts,
}: {
  deps: Deps;
  req: IncomingMessage;
  res: ServerResponse<IncomingMessage> & { req: IncomingMessage };
  url: URL;
  parts: string[];
}): Promise<boolean> {
  if (req.method === "POST" && parts[1] === "runs" && parts[2] === "activity" && parts.length === 3) {
    const { task_ids: ids } = await json(req);
    if (!Array.isArray(ids) || ids.length > 500 || !ids.every((id) => typeof id === "string")) {
      send(res, 400, { detail: "task_ids must be a list of at most 500 ids" });
      return true;
    }
    send(res, 200, { runs: deps.steps && ids.length ? await deps.steps.activity(ids) : {} });
    return true;
  }
  if (req.method === "GET" && parts[1] === "runs" && parts.length === 3) {
    const taskId = parts[2]!;
    const includeWf = url.searchParams.get("workflow") !== "0";
    const [wf, steps, steers] = await Promise.all([
      includeWf ? state(deps.temporal, taskId).catch(() => null) : Promise.resolve(null),
      deps.steps ? deps.steps.listSteps(taskId) : Promise.resolve([]),
      deps.steers ? deps.steers.listSteers(taskId) : Promise.resolve([]),
    ]);
    send(res, 200, { ...(wf ?? {}), steps, steers });
    return true;
  }
  if (req.method === "POST" && parts[1] === "runs" && parts[3] === "cancel") {
    const taskId = parts[2]!;
    await deps.core.setStatus(taskId, "cancelled");
    const told = await cancel(deps.temporal, taskId).then(
      () => true,
      (err) => err instanceof WorkflowNotFoundError,
    );
    send(res, 202, { cancelling: true, told });
    return true;
  }
  return false;
}
