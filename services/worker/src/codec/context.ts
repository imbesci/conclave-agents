import type { SerializationContext } from "@temporalio/common";

export function kmsContextFrom(ctx?: SerializationContext): Record<string, string> {
  const out: Record<string, string> = { service: "conclave-agents" };
  if (ctx && "workflowId" in ctx && typeof ctx.workflowId === "string" && ctx.workflowId) {
    out.workflow_id = ctx.workflowId;
  }
  return out;
}
export function canonicalContextJson(ctx: Record<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const k of Object.keys(ctx).sort()) {
    sorted[k] = ctx[k]!;
  }
  return JSON.stringify(sorted);
}
