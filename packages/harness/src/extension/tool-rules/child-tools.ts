import type { ToolRegistration } from "@earendil-works/pi-durable";
import { piToolName, COLLECT_TOOL, SEED_TOOL } from "./names.ts";

export const CHILD_DENIED_TOOLS = new Set([
  piToolName("sandbox", "reset"),
  piToolName("sandbox", "release"),
  piToolName("conclave", "start_session"),
  piToolName("conclave", "copy_to_room"),
  piToolName("conclave", "create_grid"),
  piToolName("conclave", "post_to_room"),
  piToolName("conclave", "save_draft"),
  piToolName("conclave", "create_room"),
  piToolName("conclave", "invite_member"),
  piToolName("conclave", "fork_room"),
  piToolName("conclave", "update_room"),
  piToolName("conclave", "promote_item"),
  piToolName("grids", "add_columns"),
  piToolName("grids", "add_files"),
  piToolName("grids", "rerun"),
  piToolName("grids", "stop"),
  piToolName("monitors", "update"),
  piToolName("monitors", "resume"),
  piToolName("monitors", "check_now"),
  piToolName("monitors", "follow"),
  piToolName("monitors", "delete"),
  piToolName("widgets", "add"),
  piToolName("widgets", "update"),
  piToolName("calculators", "propose_promotion"),
  piToolName("workflows", "run"),
  piToolName("memory", "remember"),
  piToolName("memory", "update"),
  piToolName("memory", "request_removal"),
  piToolName("memory", "pin"),
  piToolName("memory", "unpin"),
  piToolName("comments", "add"),
  piToolName("comments", "resolve"),
  piToolName("reviews", "apply_comments"),
  piToolName("file_sources", "import"),
  piToolName("digest", "mark"),
  piToolName("notifications", "manage"),
  piToolName("actions", "email_send"),
  piToolName("actions", "teams_send"),
  piToolName("crm", "create_note"),
  piToolName("docs", "publish"),
  piToolName("admin", "propose_feature_request"),
  piToolName("compliance", "propose_request"),
  COLLECT_TOOL,
]);
export const CHILD_ONLY_TOOLS = new Set([SEED_TOOL]);

export function forRun(tools: readonly ToolRegistration[], kind: "root" | "child"): ToolRegistration[] {
  const hidden = kind === "child" ? CHILD_DENIED_TOOLS : CHILD_ONLY_TOOLS;
  return tools.filter((t) => !hidden.has(t.name));
}
