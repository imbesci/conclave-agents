import { AGENTS } from "@conclave/agent-defs";
import { body, send } from "../http.ts";
import { intersect } from "../scopes.ts";
import type { Task } from "../records.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeTasks(core: FakeCore, { req, res, url, parts }: CoreRequest): Promise<boolean> {
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "steer:screen" && parts.length === 4) {
    const b = await body(req);
    if (core.steerScreenReject && core.steerScreenReject(parts[2]!, b.author, b.text)) {
      return send(res, 403, {
        detail: { error: "content_not_permitted", message: "This message cannot be posted in core room." },
      });
    }
    return send(res, 200, { allowed: true, label_ids: [] });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "reads" && parts.length === 4) {
    const b = await body(req);
    core.externalReads.push({ task: parts[2]!, server: b.server, items: b.items ?? [] });
    return send(res, 200, { recorded: (b.items ?? []).length });
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "history" && parts.length === 4) {
    core.historyAsked.push(parts[2]!);
    return send(res, 200, {
      turns: core.historyTurns,
      truncated: false,
      ...(core.historyEarlierHidden ? { earlier_messages_hidden: true } : {}),
    });
  }
  if (req.method === "POST" && parts[1] === "supervised" && parts[4] === "tend") {
    const key = `${parts[2]}:${parts[3]}`;
    const left = core.jobs.get(key);
    if (!left) return send(res, 200, { again_in: null });
    core.jobs.set(key, left - 1);
    return send(res, 200, { again_in: 0.2 });
  }
  if (req.method === "GET" && url.pathname === "/v1/playbooks") {
    return send(res, 200, [...core.playbooks.values()]);
  }
  if (req.method === "POST" && parts[1] === "playbooks" && parts[3] === "trigger") {
    const pb = core.playbooks.get(parts[2]!);
    if (!pb) return send(res, 404, { detail: "unknown playbook" });
    const b = await body(req);
    if ((b?.trigger_kind ?? "scheduled") === "scheduled" && !pb.schedule_enabled) {
      return send(res, 200, { skipped: true, reason: "playbook schedule is paused" });
    }
    if (core.roomBusyTimes > 0) {
      core.roomBusyTimes -= 1;
      return send(res, 200, { skipped: true, busy: true, reason: "room concurrency limit (3) reached" });
    }
    const t = core.root(pb.role, pb.space_id);
    return send(res, 200, {
      skipped: false,
      run_id: `pbr_${core.n}`,
      playbook_id: pb.playbook_id,
      task_id: t.task_id,
      space_id: pb.space_id,
      epoch: t.epoch,
      prompt: pb.prompt_template,
      role: pb.role,
      allowed_tools: [],
    });
  }
  if (req.method === "POST" && url.pathname === "/v1/tasks") {
    const b = await body(req);
    if (!b.parent_task_id) {
      const id = `t_${++core.n}`;
      const spaceId = String(b.space_id ?? "room");
      const autoTitle = core.autoTitleSpaces.delete(spaceId);
      const role = String(b.agent_role ?? "lead");
      const t: Task = {
        task_id: id,
        space_id: spaceId,
        epoch: 1,
        requested_by: String(b.requested_by ?? "ana"),
        agent_role: role,
        agent_version: 1,
        parent_task_id: null,
        root_task_id: id,
        scope: [...((AGENTS as any)[role]?.tools ?? [])],
        status: "running",
        purpose: "chat",
        auto_title: autoTitle,
        can_ask: b.can_ask === true,
      };
      core.tasks.set(id, t);
      return send(res, 200, t);
    }
    const parent = core.tasks.get(b.parent_task_id)!;
    const id = `t_${++core.n}`;
    let scope = intersect((AGENTS as any)[b.agent_role].tools, parent.scope);
    if (b.allowed_tools) scope = intersect(b.allowed_tools, scope);
    const t: Task = {
      ...parent,
      task_id: id,
      agent_role: b.agent_role,
      parent_task_id: parent.task_id,
      title: b.title,
      scope,
      status: "running",
    };
    core.tasks.set(id, t);
    return send(res, 200, t);
  }
  return false;
}
