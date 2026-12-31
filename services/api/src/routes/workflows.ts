import {
  listPlaybookSchedules,
  syncPlaybookSchedule,
  reconcilePlaybookSchedules,
  triggerPlaybookSchedule,
  startTask,
} from "@conclave/worker";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Deps } from "../http/dependencies.ts";
import { send, json } from "../http/json.ts";
import { routeDecision, wakeAnswered } from "../loops/waking.ts";

type AnswerScheduleRoutesOptions = {
  deps: Deps;
  req: IncomingMessage;
  res: ServerResponse<IncomingMessage> & { req: IncomingMessage };
  url: URL;
  parts: string[];
};

async function answerScheduleRoutes({
  deps,
  req,
  res,
  url,
  parts,
}: AnswerScheduleRoutesOptions): Promise<boolean> {
  if (req.method === "GET" && url.pathname === "/v1/schedules") {
    const idsParam = url.searchParams.get("ids");
    const filterIds = idsParam
      ? new Set(
          idsParam
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        )
      : undefined;
    const schedules = await listPlaybookSchedules(deps.temporal, filterIds);
    send(res, 200, schedules);
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/schedules/sync") {
    let b: any;
    try {
      b = await json(req);
    } catch {
      send(res, 400, { detail: "invalid JSON body" });
      return true;
    }
    if (b && b.playbook_id && b.slug) {
      const synced = await syncPlaybookSchedule(deps.temporal, b);
      send(res, 200, { synced });
      return true;
    }
    const all = await reconcilePlaybookSchedules(deps.temporal, deps.core);
    send(res, 200, { schedules: all });
    return true;
  }
  if (req.method === "POST" && parts[1] === "schedules" && parts[3] === "trigger" && parts.length === 4) {
    const scheduleId = decodeURIComponent(parts[2]!);
    await triggerPlaybookSchedule(deps.temporal, scheduleId);
    send(res, 202, { triggered: true, schedule_id: scheduleId });
    return true;
  }
  if (req.method === "POST" && parts[1] === "playbooks" && parts[3] === "run" && parts.length === 4) {
    const playbookId = parts[2]!;
    let b: any;
    try {
      b = await json(req);
    } catch {
      send(res, 400, { detail: "invalid JSON body" });
      return true;
    }
    const tr = await deps.core.triggerPlaybook(playbookId, {
      triggerKind: "manual",
      triggeredBy: b.requested_by,
      spaceId: b.space_id,
      input: String(b.input ?? ""),
    });
    if (tr.skipped) {
      send(res, 409, { detail: tr.reason });
      return true;
    }
    let workflowId: string;
    try {
      workflowId = await startTask(deps.temporal, tr.task_id, tr.prompt);
    } catch (err) {
      await deps.core.setStatus(tr.task_id, "failed").catch(() => undefined);
      throw err;
    }
    send(res, 201, {
      run_id: tr.run_id,
      task_id: tr.task_id,
      workflow_id: workflowId,
      epoch: tr.epoch,
    });
    return true;
  }
  send(res, 404, { detail: "not found" });
  return false;
}

export async function answerWorkflowRoutes({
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
  if (req.method === "POST" && parts[1] === "approvals" && parts[3] === "decided") {
    const approvalId = parts[2]!;
    const told = await routeDecision(deps.core, deps.temporal, deps.parks, approvalId);
    if (told === "pending") {
      send(res, 409, { detail: "not decided yet" });
      return true;
    }
    if (!told.length) {
      send(res, 404, {
        detail: "nothing is waiting on this approval",
      });
      return true;
    }
    send(res, 202, { routed: true, workflow_id: told[0] });
    return true;
  }
  if (req.method === "POST" && parts[1] === "questions" && parts[3] === "answered" && parts.length === 4) {
    await wakeAnswered(deps.core, deps.temporal, deps.parks);
    send(res, 202, { routed: true });
    return true;
  }
  return answerScheduleRoutes({ deps, req, res, url, parts });
}
