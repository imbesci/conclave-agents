import { CoreHttpError } from "../core/errors.ts";
import type { AgentToolManifestEntry } from "./types.ts";

export function rethrowActionable(err: unknown, subject?: string): never {
  if (err instanceof CoreHttpError) {
    const detail = err.detail as { problems?: string[]; message?: string } | string | undefined;
    if (err.status === 409) {
      if (detail && typeof detail === "object" && typeof detail.message === "string") {
        throw new Error(detail.message);
      }
      throw err;
    }
    if (
      subject &&
      detail &&
      typeof detail === "object" &&
      Array.isArray(detail.problems) &&
      detail.problems.length
    ) {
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
export function interpolate(tpl: string, args: Record<string, unknown>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => String(args[k] ?? "")).trim();
}
export function formatDetail(
  mode: string | undefined,
  res: Record<string, unknown>,
  args: Record<string, unknown>,
): string | undefined {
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
  if (mode === "diagram_read")
    return `${res.title} (v${res.version})${res.has_unsaved_live_edits ? " · live edits" : ""}`;
  if (mode === "scenario_run") {
    const n = Array.isArray(res.batch_results) ? res.batch_results.length : 0;
    return n > 0 ? `${res.title} v${res.version} · ${n} runs` : `${res.title} v${res.version}`;
  }
  if (mode === "grids_read") {
    const n = Array.isArray(res.items) ? res.items.length : 0;
    const total = typeof res.files_matching === "number" ? res.files_matching : n;
    return total > n ? `${n} of ${total} files` : `${n} ${n === 1 ? "file" : "files"}`;
  }
  if (mode === "monitor_create")
    return res.needs_confirmation ? "Waiting for the person to confirm" : "Watching";
  if (mode === "wf_get") {
    const k = String(args.key ?? "").trim();
    return res.found ? k : `${k} (not set)`;
  }
  if (mode === "digest_publish") return `Score ${res.relevance_score}/100`;
  return undefined;
}
export function buildFeatureRequest(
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
    if (validatePath && !val)
      throw new Error(spec.required_path_hint ?? `${spec.required_path_param} is empty.`);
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
