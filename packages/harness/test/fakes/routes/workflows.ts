import { body, send } from "../http.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeWorkflows(
  core: FakeCore,
  { req, res, url, parts }: CoreRequest,
): Promise<boolean> {
  if (
    req.method === "GET" &&
    parts[1] === "internal" &&
    parts[2] === "connector-user-secrets" &&
    parts.length === 4
  ) {
    const sid = decodeURIComponent(parts[3]!);
    const pid = url.searchParams.get("principal_id") ?? "";
    const tok = core.userConnectorSecrets.get(`${sid}:${pid}`);
    return send(
      res,
      200,
      tok
        ? { configured: true, token: tok }
        : { configured: false, token: "", blocked_reason: "not_connected" },
    );
  }
  if (req.method === "POST" && parts[1] === "bus-events" && parts[2] === "emit") {
    const b = (await body(req)) ?? {};
    core.emittedBusEvents.push(b);
    return send(res, 200, {
      ok: true,
      duplicate: false,
      bus_event_id: `bev_${++core.n}`,
      event_type: b.event_type,
    });
  }
  if (parts[1] === "tasks" && parts[3] === "workflow-state") {
    if (req.method === "GET" && parts.length === 4) {
      return send(res, 200, {
        workflow_id: "wf_1",
        keys: [...core.workflowState.keys()].map((k) => ({ key: k, updated_at: new Date().toISOString() })),
      });
    }
    const key = decodeURIComponent(parts[4] ?? "");
    if (req.method === "GET" && parts.length === 5) {
      return send(
        res,
        200,
        core.workflowState.has(key)
          ? { found: true, key, value: core.workflowState.get(key) }
          : { found: false, key, value: null },
      );
    }
    if (req.method === "PUT" && parts.length === 5) {
      const b = (await body(req)) ?? {};
      core.workflowState.set(key, b.value);
      return send(res, 200, { ok: true, key, updated_at: new Date().toISOString() });
    }
    if (req.method === "DELETE" && parts.length === 5) {
      core.workflowState.delete(key);
      return send(res, 200, { ok: true, deleted: true, key });
    }
  }
  if (parts[1] === "tasks" && parts[3] === "digest") {
    if (req.method === "POST" && parts.length === 4) {
      const b = (await body(req)) ?? {};
      const item = { item_id: `dig_${++core.n}`, ...b };
      core.digestItems.push(item);
      return send(res, 200, {
        ok: true,
        item_id: item.item_id,
        relevance_score: Number(b.relevance_score ?? 60),
      });
    }
    if (req.method === "GET" && parts[4] === "feedback") {
      return send(res, 200, { feedback: [] });
    }
  }
  return false;
}
