import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { BUILTIN_UNSAFE_NAMES, CORE_TOOL_MANIFEST } from "./manifest.ts";
import { buildFeatureRequest, interpolate, formatDetail, rethrowActionable } from "./requests.ts";
import type { AgentToolManifestEntry, FeatureTool } from "./types.ts";

export function buildFeatureTools(manifest: AgentToolManifestEntry[]): FeatureTool[] {
  return manifest.map((spec): FeatureTool => ({
    name: spec.name,
    description: spec.description,
    ...(spec.description_if?.length ? { descriptionIf: spec.description_if } : {}),
    parameters: spec.parameters as ToolRegistration["parameters"],
    ...(typeof spec.log_as === "string" ? { logAs: spec.log_as } : {}),
    replay: BUILTIN_UNSAFE_NAMES.has(spec.name) ? "unsafe" : spec.replay,
    gateArgs: (args) => buildFeatureRequest(spec, args, "", { validatePath: false }).gateArgs,
    label: (args) => {
      if (spec.name === "scenarios.list" && typeof args.query === "string" && args.query.trim()) {
        return `Find calculators: ${args.query.trim()}`;
      }
      if (spec.name === "scenarios.run") {
        const target = String(args.slug ?? args.calc_id ?? args.scenario_id ?? "calculator").trim();
        const count = Array.isArray(args.batch) ? args.batch.length : 0;
        return count > 0 ? `Run calculator ${target} (${count} cases)` : `Run calculator ${target}`;
      }
      if (spec.name === "scenarios.create") {
        const doc = args.document as { title?: unknown } | undefined;
        const title = String(args.title || doc?.title || args.from_slug || "calculator").trim();
        return `Build calculator: ${title}`;
      }
      if (spec.name === "diagrams.list" && typeof args.query === "string" && args.query.trim()) {
        return `List diagrams: ${args.query.trim()}`;
      }
      if (spec.name === "grids.list" && typeof args.query === "string" && args.query.trim()) {
        return `List review grids matching "${args.query.trim()}"`;
      }
      if (spec.name === "conclave.find_work" && !(typeof args.query === "string" && args.query.trim())) {
        return "Look at recent work across rooms";
      }
      if (spec.name === "digest.publish") return `Publish digest: ${String(args.title ?? "").slice(0, 60)}`;
      return interpolate(spec.label_template ?? spec.name, args);
    },
    run: async ({ core, task, callId }, args) => {
      try {
        const req = buildFeatureRequest(spec, args, callId, { validatePath: true });
        if (spec.name === "events.emit") {
          const out = await core.emitBusEvent({
            task_id: task.taskId,
            event_type: String(req.body?.event_type ?? ""),
            subject_ref: String(req.body?.subject_ref ?? ""),
            payload: (req.body?.payload as Record<string, unknown>) ?? {},
            idempotency_key: String(req.body?.idempotency_key ?? ""),
          });
          return { value: out as unknown as JsonValue, detail: String(args.event_type ?? "") };
        }

        const res =
          (await core.taskCall<Record<string, unknown>>(task.taskId, spec.method, req.path, req.body)) ?? {};
        const value = (spec.unwrap_field ? res[spec.unwrap_field] : res) as JsonValue;
        const labelIds = Array.isArray(res.label_ids) ? (res.label_ids as number[]) : undefined;
        const artifactIds =
          spec.returns_artifact && typeof res.artifact_id === "string" ? [res.artifact_id] : undefined;
        return {
          value,
          detail: formatDetail(spec.detail_mode, res, args),
          ...(labelIds ? { labelIds } : {}),
          ...(artifactIds ? { artifactIds } : {}),
        };
      } catch (err) {
        rethrowActionable(err, spec.error_subject);
      }
    },
  }));
}

export const FEATURE_TOOLS: FeatureTool[] = buildFeatureTools(CORE_TOOL_MANIFEST);
