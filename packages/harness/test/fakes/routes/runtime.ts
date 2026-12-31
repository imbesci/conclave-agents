import { toolMatches } from "@conclave/agent-defs";
import { CORE_TOOL_MANIFEST } from "../../../src/tools/manifest.ts";
import { body, send } from "../http.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeRuntime(core: FakeCore, { req, res, url, parts }: CoreRequest): Promise<boolean> {
  if (req.method === "POST" && url.pathname === "/v1/task-tokens") {
    const { task_id, tool, approval_id } = await body(req);
    const t = core.tasks.get(task_id);
    if (!t) return send(res, 404, { detail: "unknown task" });
    if (t.status !== "running") return send(res, 403, { detail: { reason: `task is ${t.status}` } });
    if (!t.scope.some((p) => toolMatches(p, tool)))
      return send(res, 403, {
        detail: { reason: `${t.requested_by} may not use ${tool}` },
      });
    core.mints.push({ task: task_id, tool, ...(approval_id ? { approval_id } : {}) });
    return send(res, 200, {
      token: `tok|${task_id}|${tool}`,
      expires_at: 0,
      audience: tool.split(".")[0],
    });
  }
  if (req.method === "POST" && url.pathname === "/v1/tasks/check-tool-approval") {
    const { tool, call_id } = await body(req);
    core.gateCalls.push({ tool, call_id });
    const gate = core.toolGates.get(tool);
    if (!gate) return send(res, 200, { status: "ok" });
    return send(res, 200, {
      status: gate.status,
      approval_id: gate.approvalId,
      reason: gate.reason,
    });
  }
  if (req.method === "GET" && url.pathname === "/v1/agent-tools/manifest") {
    return send(res, 200, { version: 1, tools: CORE_TOOL_MANIFEST });
  }
  if (req.method === "GET" && url.pathname === "/v1/config/runtime") {
    return send(res, 200, {
      version: 1,
      model_provider: "",
      lead_model: "",
      specialist_model: "",
      openrouter_secret_stored: core.providerSecrets.has("openrouter"),
      max_task_runtime_seconds: 1800,
      actions_frozen: false,
      disabled_servers: [],
      disabled_tools: [],
      replay_safe_tools: [],
      ...core.runtimeConfigOverride,
    });
  }
  if (
    req.method === "GET" &&
    parts[1] === "internal" &&
    parts[2] === "provider-secrets" &&
    parts.length === 4
  ) {
    const key = core.providerSecrets.get(parts[3]!);
    return send(res, 200, { configured: Boolean(key), api_key: key ?? "" });
  }
  if (
    req.method === "GET" &&
    parts[1] === "internal" &&
    parts[2] === "connector-secrets" &&
    parts.length === 4
  ) {
    const tok = core.connectorSecrets.get(parts[3]!);
    return send(res, 200, { configured: Boolean(tok), token: tok ?? "" });
  }
  return false;
}
