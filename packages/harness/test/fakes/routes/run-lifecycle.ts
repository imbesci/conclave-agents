import { body, send } from "../http.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeRunLifecycle(
  core: FakeCore,
  { req, res, url, parts }: CoreRequest,
): Promise<boolean> {
  if (req.method === "POST" && url.pathname === "/v1/tasks/at-work") {
    const { after, limit } = (await body(req)) as { after: string; limit: number };
    const ids = [...core.tasks.values()]
      .filter((t) => t.status === "running" && !t.parent_task_id)
      .map((t) => t.task_id);
    return send(res, 200, {
      task_ids: ids
        .sort()
        .filter((id) => id > after)
        .slice(0, limit),
    });
  }
  if (req.method === "POST" && url.pathname === "/v1/tasks/lost") {
    const { task_ids: ids } = (await body(req)) as { task_ids: string[] };
    const ended = ids.filter((id) => core.tasks.get(id)?.status === "running");
    for (const id of ended) core.tasks.get(id)!.status = "failed";
    return send(res, 200, { ended });
  }
  if (req.method === "POST" && url.pathname === "/v1/tasks/stopped") {
    const { task_ids: ids } = (await body(req)) as { task_ids: string[] };
    const stopped = ids
      .filter((id) => core.tasks.get(id)?.status === "cancelled")
      .map((id) => [id, core.stoppedAgo.get(id) ?? 0]);
    return send(res, 200, { stopped: Object.fromEntries(stopped) });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "reopen") {
    const t = core.tasks.get(parts[2]!);
    if (!t?.parent_task_id) return send(res, 400, { detail: "only a subagent can be put back to work" });
    if (core.tasks.get(t.parent_task_id)?.status !== "running")
      return send(res, 409, { detail: "parent task is not running" });
    if (t.status === "cancelled") return send(res, 409, { detail: "core subagent was stopped" });
    t.status = "running";
    core.reopened.push(t.task_id);
    return send(res, 200, t);
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "status") {
    const { status, usage } = await body(req);
    core.statuses.push({ task: parts[2]!, status, ...(usage ? { usage } : {}) });
    const t = core.tasks.get(parts[2]!);
    if (t) t.status = status;
    return send(res, 200, {});
  }
  return false;
}
