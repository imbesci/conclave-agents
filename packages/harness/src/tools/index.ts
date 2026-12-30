/**
 * Manifest-driven core feature tools (`scenarios.*`, `diagrams.*`, `grids.*`, `monitors.*`,
 * `conclave.*`, `workflow_state.*`, `digest.*`, `events.emit`).
 *
 * Core serves the canonical tool schema manifest at `GET /v1/agent-tools/manifest`; `buildFeatureTools` compiles any
 * validated manifest into runnable `FeatureTool` registrations, with the byte-identical `manifest.json` fallback.
 */
import { readFileSync } from "node:fs";
import { toolMatches } from "@conclave/agent-defs";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import { type CoreClient, CoreHttpError } from "../core.ts";
import { createLogger } from "../observability.ts";

const toolsLog = createLogger("conclave.harness.tools");

/** Words that are only for a run in which `tool` isn't turned off, so that nobody is told of what they can't use. */
export type WordsIf = { tool: string; text: string };

export type FeatureTool = {
  /** `server.name`, e.g. `monitors.create`. The model sees `monitors__create`. */
  name: string;
  description: string;
  /** Added to the description, each when its tool is on. */
  descriptionIf?: WordsIf[];
  parameters: ToolRegistration["parameters"];
  /** `safe` only when running it twice changes nothing. */
  replay: "safe" | "unsafe";
  /** What the activity log shows, in plain words. */
  label: (args: Record<string, unknown>) => string;
  /** Optional custom gate arguments (e.g. SHA-256 digest instead of huge inline content). */
  gateArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
  /** The tool's name in the activity log, for one that may be about somewhere else than the room that can read the log.
   * Then the log never gets its arguments, result or errors either. */
  logAs?: string;
  /** Optional custom args preview for activity logs. */
  argsPreview?: (args: Record<string, unknown>) => string | undefined;
  run: (
    ctx: { core: CoreClient; task: { taskId: string; rootTaskId: string; role: string; spaceId: string; requestedBy: string }; callId: string },
    args: Record<string, unknown>,
  ) => Promise<{
    value: JsonValue;
    detail?: string;
    labelIds?: number[];
    artifactIds?: string[];
    /** Text that may name tools to use, such as a skill's instructions. Those it names are loaded. */
    names?: string;
  }>;
};

export type AgentToolManifestEntry = {
  name: string;
  description: string;
  /** `tool` can also be a part of a tool that has a switch of its own, such as `pages.store`. */
  description_if?: WordsIf[];
  replay: "safe" | "unsafe";
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  parameters: Record<string, unknown>;
  required_path_param?: string;
  required_path_hint?: string;
  body_fields?: string[];
  query_map?: Record<string, string>;
  query_bool?: string[];
  query_int?: Record<string, [number, number, number]>;
  include_call_id?: boolean;
  log_as?: string;
  unwrap_field?: string;
  returns_artifact?: boolean;
  error_subject?: string;
  detail_mode?: string;
  label_template?: string;
};

/** `base` with the words for what is on, given the patterns of what is turned off. */
export function withWordsIf(base: string, words: readonly WordsIf[] | undefined, off: readonly string[]): string {
  return [base, ...(words ?? []).filter((w) => !off.some((p) => toolMatches(p, w.tool))).map((w) => w.text)].filter(Boolean).join(" ");
}

const VALID_METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const TOOL_NAME_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const ALLOWED_REMOTE_NAMESPACES = new Set([
  "scenarios",
  "diagrams",
  "pages",
  "widgets",
  "grids",
  "conclave",
  "monitors",
  "workflow_state",
  "digest",
  "events",
  "artifacts",
  "history",
  "question_sets",
  "calculators",
  "workflows",
  "skills",
  "playbooks",
  "memory",
  "diffs",
  "comments",
  "reviews",
  "verification",
  "signoff",
  "file_sources",
  "notifications",
  "admin",
  "compliance",
]);

/** Built-in canonical manifest loaded from `manifest.json` (byte-identical to core's `agent_tools_manifest.json`). */
export const CORE_TOOL_MANIFEST: AgentToolManifestEntry[] = JSON.parse(
  readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as AgentToolManifestEntry[];

const BUILTIN_MANIFEST_NAMES = new Set(CORE_TOOL_MANIFEST.map((t) => t.name));
const BUILTIN_UNSAFE_NAMES = new Set(
  CORE_TOOL_MANIFEST.filter((t) => t.replay === "unsafe").map((t) => t.name),
);

function isValidManifestEntry(raw: unknown): raw is AgentToolManifestEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.name === "string" &&
    TOOL_NAME_RE.test(e.name) &&
    ALLOWED_REMOTE_NAMESPACES.has(e.name.split(".")[0]!) &&
    typeof e.description === "string" &&
    e.description.length > 0 &&
    (e.description_if === undefined ||
      (Array.isArray(e.description_if) &&
        e.description_if.every((w) => typeof w?.tool === "string" && TOOL_NAME_RE.test(w.tool) && typeof w.text === "string"))) &&
    (e.replay === "safe" || e.replay === "unsafe") &&
    typeof e.method === "string" &&
    VALID_METHODS.has(e.method) &&
    typeof e.path === "string" &&
    e.path.startsWith("/") &&
    Boolean(e.parameters && typeof e.parameters === "object" && !Array.isArray(e.parameters))
  );
}

function rethrowActionable(err: unknown, subject?: string): never {
  if (err instanceof CoreHttpError) {
    const detail = err.detail as { problems?: string[]; message?: string } | string | undefined;
    if (err.status === 409) {
      // Preserve string 409s (task cancelled/stopped, epoch change) as CoreHttpError for handleCore409;
      // unwrap only structured conflict payloads (e.g. diagram expected_version conflicts).
      if (detail && typeof detail === "object" && typeof detail.message === "string") {
        throw new Error(detail.message);
      }
      throw err;
    }
    if (subject && detail && typeof detail === "object" && Array.isArray(detail.problems) && detail.problems.length) {
      throw new Error(`${subject} — fix these problems and try again:\n- ${detail.problems.join("\n- ")}`);
    }
    if (detail && typeof detail === "object" && typeof detail.message === "string") {
      throw new Error(detail.message);
    }
    if (typeof detail === "string") {
      throw new Error(detail);
    }
  }
  throw err;
}

function interpolate(tpl: string, args: Record<string, unknown>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => String(args[k] ?? "")).trim();
}

function formatDetail(mode: string | undefined, res: Record<string, unknown>, args: Record<string, unknown>): string | undefined {
  if (!mode) return undefined;
  if (mode.startsWith("count:")) {
    const [, field, unit] = mode.split(":");
    const arr = res[field!];
    const n = typeof res.count === "number" ? res.count : Array.isArray(arr) ? arr.length : 0;
    return `${n} ${unit}${n === 1 ? "" : "s"}`;
  }
  if (mode.startsWith("field:")) return String(res[mode.slice(6)] ?? "");
  if (mode.startsWith("arg:")) return String(args[mode.slice(4)] ?? "");
  if (mode.startsWith("literal:")) return interpolate(mode.slice(8), args);
  if (mode === "title_version") return `${res.title} (v${res.version})`;
  if (mode === "diagram_read") return `${res.title} (v${res.version})${res.has_unsaved_live_edits ? " · live edits" : ""}`;
  if (mode === "scenario_run") {
    const n = Array.isArray(res.batch_results) ? res.batch_results.length : 0;
    return n > 0 ? `${res.title} v${res.version} · ${n} runs` : `${res.title} v${res.version}`;
  }
  if (mode === "grids_read") {
    const n = Array.isArray(res.items) ? res.items.length : 0;
    const total = typeof res.files_matching === "number" ? res.files_matching : n;
    return total > n ? `${n} of ${total} files` : `${n} ${n === 1 ? "file" : "files"}`;
  }
  if (mode === "monitor_create") return res.needs_confirmation ? "Waiting for the person to confirm" : "Watching";
  if (mode === "wf_get") {
    const k = String(args.key ?? "").trim();
    return res.found ? k : `${k} (not set)`;
  }
  if (mode === "digest_publish") return `Score ${res.relevance_score}/100`;
  return undefined;
}

function buildFeatureRequest(
  spec: AgentToolManifestEntry,
  args: Record<string, unknown>,
  callId: string,
  { validatePath = true }: { validatePath?: boolean } = {},
): { path: string; body: Record<string, unknown> | undefined; gateArgs: Record<string, unknown> } {
  if (spec.name === "events.emit") {
    const payload =
      args.payload && typeof args.payload === "object" && !Array.isArray(args.payload)
        ? (args.payload as Record<string, unknown>)
        : {};
    const eventArgs = {
      event_type: String(args.event_type ?? ""),
      subject_ref: typeof args.subject_ref === "string" ? args.subject_ref : "",
      payload,
      idempotency_key: typeof args.idempotency_key === "string" ? args.idempotency_key : "",
    };
    return { path: spec.path, body: eventArgs, gateArgs: eventArgs };
  }

  let path = spec.path;
  const gateArgs: Record<string, unknown> = {};
  if (spec.required_path_param) {
    const val = String(args[spec.required_path_param] ?? "").trim();
    if (validatePath && !val) throw new Error(spec.required_path_hint ?? `${spec.required_path_param} is empty.`);
    path = path.replace(`{${spec.required_path_param}}`, encodeURIComponent(val));
    gateArgs[spec.required_path_param] = val;
  }

  const qs = new URLSearchParams();
  for (const [argKey, qKey] of Object.entries(spec.query_map ?? {})) {
    if (typeof args[argKey] === "string" && args[argKey].trim()) {
      const trimmed = args[argKey].trim();
      qs.set(qKey, trimmed);
      gateArgs[qKey] = trimmed;
    }
  }
  for (const bk of spec.query_bool ?? []) {
    if (args[bk] === true) {
      qs.set(bk, "true");
      gateArgs[bk] = true;
    }
  }
  for (const [ik, [lo, hi, def]] of Object.entries(spec.query_int ?? {})) {
    const raw = typeof args[ik] === "number" ? Math.max(lo, Math.min(hi, Math.round(args[ik]))) : def;
    qs.set(ik, String(raw));
    gateArgs[ik] = raw;
  }
  if (qs.size > 0) path += `?${qs.toString()}`;

  let body: Record<string, unknown> | undefined;
  if (spec.method === "POST" || spec.method === "PUT") {
    if (spec.include_call_id && spec.body_fields) {
      const fields = Object.fromEntries(spec.body_fields.map((k) => [k, args[k]]));
      body = { ...fields, call_id: callId };
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined) gateArgs[k] = v;
      }
    } else if (spec.include_call_id) {
      const watch = { schedule: { every: "weekday" }, on_changes: ["files", "documents", "data"] };
      const given = args.schedule !== undefined || args.on_changes !== undefined ? {} : watch;
      const merged = { ...given, ...args };
      body = { ...merged, call_id: callId };
      for (const [k, v] of Object.entries(merged)) {
        if (k !== "call_id" && v !== undefined) gateArgs[k] = v;
      }
    } else if (spec.body_fields) {
      body = {};
      for (const k of spec.body_fields) {
        if (args[k] !== undefined) {
          body[k] = k === "note" && typeof args[k] === "string" ? args[k].trim() : args[k];
          if (k === "note" && body[k] === "") delete body[k];
        }
      }
      if (spec.name === "grids.list" && typeof body.query !== "string") body.query = "";
      for (const [k, v] of Object.entries(body)) {
        gateArgs[k] = v;
      }
    } else {
      body = { ...args };
      for (const [k, v] of Object.entries(body)) {
        if (k !== "call_id" && v !== undefined) gateArgs[k] = v;
      }
    }
  }
  return { path, body, gateArgs };
}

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

        const res = (await core.taskCall<Record<string, unknown>>(task.taskId, spec.method, req.path, req.body)) ?? {};
        const value = (spec.unwrap_field ? res[spec.unwrap_field] : res) as JsonValue;
        const labelIds = Array.isArray(res.label_ids) ? (res.label_ids as number[]) : undefined;
        const artifactIds = spec.returns_artifact && typeof res.artifact_id === "string" ? [res.artifact_id] : undefined;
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

const MANIFEST_TTL_MS = 5 * 60_000;
const manifestCache = new Map<string, { tools: FeatureTool[]; expiresAt: number }>();
const inflightLoads = new Map<string, Promise<FeatureTool[]>>();

/** Clear cached remote manifests (used in tests). */
export function clearFeatureToolCache(): void {
  manifestCache.clear();
  inflightLoads.clear();
}

function withLocalTestTools(tools: FeatureTool[]): FeatureTool[] {
  const names = new Set(tools.map((t) => t.name));
  const extras = FEATURE_TOOLS.filter((t) => !BUILTIN_MANIFEST_NAMES.has(t.name) && !names.has(t.name));
  return extras.length ? [...tools, ...extras] : tools;
}

/** Load feature tools dynamically from conclave-core's `/v1/agent-tools/manifest` with TTL caching and fail-open fallback. */
export async function loadFeatureTools(core: CoreClient): Promise<FeatureTool[]> {
  const key = core.sessionUrl;
  const now = Date.now();
  const hit = manifestCache.get(key);
  if (hit && hit.expiresAt > now) return withLocalTestTools(hit.tools);
  const inflight = inflightLoads.get(key);
  if (inflight) return withLocalTestTools(await inflight);

  const pending = (async (): Promise<FeatureTool[]> => {
    await Promise.resolve();
    try {
      const manifest = await core.getAgentToolsManifest?.();
      if (
        manifest &&
        manifest.version === 1 &&
        Array.isArray(manifest.tools) &&
        manifest.tools.length > 0 &&
        manifest.tools.every(isValidManifestEntry)
      ) {
        const compiled = buildFeatureTools(manifest.tools);
        manifestCache.set(key, { tools: compiled, expiresAt: Date.now() + MANIFEST_TTL_MS });
        return compiled;
      }
      if (manifest !== undefined) {
        toolsLog.warn("invalid /v1/agent-tools/manifest response; using built-in fallback", {
          event: "tools.manifest_invalid",
        });
      }
    } catch (err) {
      toolsLog.warn(`failed to fetch /v1/agent-tools/manifest from ${key}; using built-in fallback`, {
        event: "tools.manifest_fetch_failed",
        error: err,
      });
    } finally {
      inflightLoads.delete(key);
    }
    return FEATURE_TOOLS;
  })();

  inflightLoads.set(key, pending);
  return withLocalTestTools(await pending);
}
