import { body, send } from "../http.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeAnswers(core: FakeCore, { req, res, url, parts }: CoreRequest): Promise<boolean> {
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "auto-title" && parts.length === 4) {
    const b = await body(req);
    const taskId = parts[2]!;
    const task = core.tasks.get(taskId);
    const title = String(b?.title ?? "").trim();
    core.autoTitleCalls.push({ task: taskId, title });
    return send(res, 200, {
      updated: core.autoTitleUpdated,
      space_id: task?.space_id ?? "ps_test",
      name: core.autoTitleUpdated ? title : core.autoTitleExistingName,
    });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "stream") {
    core.streamed.push(parts[2]!);
    core.streamEvents.push({ task: parts[2]!, ...(await body(req)) });
    return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/v1/launches/claim") {
    return send(res, 200, core.launches.splice(0, (await body(req)).limit));
  }
  if (req.method === "POST" && parts[1] === "launches" && parts.length === 4) {
    core.launchEvents.push(`${parts[2]}:${parts[3]}`);
    return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "result") {
    core.submitted.push({ task: parts[2]!, ...(await body(req)) });
    const t = core.tasks.get(parts[2]!);
    if (t) t.status = "done";
    return send(res, 200, { ok: true, status: "done" });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "deliver") {
    const b = await body(req);
    core.delivered.push({ task: parts[2]!, body: b.body });
    core.deliveredMeta.push({
      task: parts[2]!,
      author: b.author,
      usage: b.usage,
    });
    return send(res, 200, {
      delivered_to: "space",
      space_id: "room",
      message_id: `msg_${core.delivered.length}`,
    });
  }
  return false;
}
