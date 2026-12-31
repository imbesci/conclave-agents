import type { CoreClient } from "../core/client/client.ts";
import type { RuntimeConnectorConfig } from "../core/settings.ts";
import type { TaskRecord } from "../core/records/tasks.ts";
import { type DynamicServerConfig, BUILTIN_MCP_SERVERS } from "../mcp/types.ts";
import { runLog } from "./log.ts";
import type { RunDeps } from "./types.ts";

export function unconnectedNote(c: RuntimeConnectorConfig, blocked: string): string {
  const what = c.description?.trim() ? ` (${c.description.trim().replace(/\.+$/, "")})` : "";
  const why: Record<string, string> = {
    not_connected:
      "the person who asked hasn't connected their account. They can under Preferences > Connected accounts",
    token_expired:
      "the connection of the person who asked has expired. They can renew it under Preferences > Connected accounts",
    personal_space_only:
      "it reads the person's own account, so it only works in their personal space and not in a shared room",
    shared_room_oauth_requires_private_room: "it uses per-user accounts, so it cannot run in a division room",
    all_members_must_connect:
      "every member of this room needs to connect their own account before it can be used here",
    strict_mode_disallows_shared_oauth:
      "strict label mode does not allow per-user OAuth reads in a multi-person room",
    connector_label_not_permitted:
      "not everyone in this room has clearance for the data behind this connector",
    connector_unclassified: "an administrator must classify this connector's data before it can be used",
    shared_room_oauth_requires_read_allowlist:
      "an administrator must configure an explicit read-only tool allowlist before this per-user connector can be used in a shared room",
  };
  return `${c.display_name || c.server_id}${what}: ${why[blocked] ?? "the account of the person who asked couldn't be used right now"}.`;
}
export async function resolveConnectors(
  task: TaskRecord,
  deps: RunDeps,
  rtCfg: Awaited<ReturnType<CoreClient["runtimeConfig"]>>,
) {
  const connectorMeta = new Map<string, RuntimeConnectorConfig>();
  const dynamicServers = new Map<string, DynamicServerConfig>();
  const disabledConnectors = new Set<string>();
  const scopeServersSet = new Set(task.scope.map((p) => p.split(".")[0]!));
  const unconnectedServices: string[] = [];
  const connectors = await Promise.all(
    (rtCfg?.connectors ?? []).map(async (c) => {
      const url = (c.url || deps.bridge.servers[c.server_id] || "").trim();
      if (!c.enabled || !url || !scopeServersSet.has(c.server_id)) return { c, url };
      if (c.auth_type === "bearer_secret") {
        try {
          const sec = await deps.core.getInternalConnectorSecret(c.server_id, task.task_id);
          if (sec.configured && sec.token.trim()) return { c, url, bearerToken: sec.token.trim() };
          if (sec.blocked_reason) return { c, url, blocked: sec.blocked_reason };
        } catch (err) {
          runLog.warn(`failed to fetch secret for connector ${c.server_id}`, {
            event: "harness.connector_secret_failed",
            fields: { server_id: c.server_id, task_id: task.task_id },
            error: err,
          });
        }
      } else if (c.auth_type === "user_oauth") {
        try {
          const sec = await deps.core.getInternalConnectorUserSecret?.(
            c.server_id,
            task.task_id,
            task.requested_by,
          );
          if (sec?.configured && sec.token.trim()) {
            return { c, url, bearerToken: sec.token.trim(), tokensByMember: sec.tokens_by_member };
          }
          return { c, url, blocked: sec?.blocked_reason ?? "" };
        } catch (err) {
          runLog.warn(`failed to fetch user OAuth token for ${c.server_id}`, {
            event: "harness.connector_oauth_failed",
            fields: { server_id: c.server_id, task_id: task.task_id },
            error: err,
          });
          return { c, url, blocked: "" };
        }
      }
      return { c, url };
    }),
  );
  for (const { c, url, bearerToken, tokensByMember, blocked } of connectors) {
    connectorMeta.set(c.server_id, c);
    if (!c.enabled) {
      disabledConnectors.add(c.server_id);
      continue;
    }
    if (!url) continue;
    if (blocked !== undefined) {
      disabledConnectors.add(c.server_id);
      unconnectedServices.push(unconnectedNote(c, blocked));
      continue;
    }
    const isBuiltin = BUILTIN_MCP_SERVERS.has(c.server_id);
    dynamicServers.set(c.server_id, {
      url,
      ...(!isBuiltin && c.timeout_seconds ? { timeoutMs: c.timeout_seconds * 1000 } : {}),
      authType: c.auth_type ?? (isBuiltin ? "broker_jwt" : "none"),
      ...(c.access_mode ? { accessMode: c.access_mode } : {}),
      ...(c.read_only_tools !== undefined ? { readOnlyTools: c.read_only_tools } : {}),
      ...(bearerToken ? { bearerToken } : {}),
      ...(tokensByMember ? { tokensByMember } : {}),
      catalogVersion: c.catalog_version ?? 0,
    });
  }
  return { connectorMeta, dynamicServers, disabledConnectors, unconnectedServices };
}
