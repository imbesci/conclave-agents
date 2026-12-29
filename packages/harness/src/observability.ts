/**
 * Unified W3C OpenTelemetry tracing and structured JSON logging for Conclave TypeScript services
 * (`conclave-agents-api`, `conclave-agents-worker`, `@conclave/harness`, `@conclave/agent-defs`).
 *
 * Guarantees:
 * - Always registers a real `NodeTracerProvider` (even when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset) so
 *   W3C `traceparent` generation, extraction, propagation, HTTP response `X-Trace-Id`, and log-to-trace
 *   correlation work identically in local dev, unit tests, and EKS.
 * - Traceparent-only W3C propagator (no W3C baggage, no `tracestate` forwarding) so untrusted payloads
 *   cannot smuggle data across services or into external connectors.
 * - Uses an AWS X-Ray-compatible W3C Trace ID generator (`<8-hex epoch seconds><24-hex random>`) so
 *   every trace ID is valid W3C Trace Context AND accepted natively by AWS X-Ray `PutTraceSegments`.
 * - Adapts Temporal `@temporalio/interceptors-opentelemetry` v1 workflow spans (`instrumentationLibrary`,
 *   `parentSpanId`) into OTel SDK v2 `ReadableSpan` shape (`instrumentationScope`, `parentSpanContext`)
 *   and sanitizes all spans before OTLP export.
 * - Emits the exact same canonical JSON log schema as Conclave Python services (`ts`, `level`, `service`,
 *   `logger`, `event`, `msg`, `trace_id`, `span_id`, `trace_flags`, `xray_trace_id`, safe domain fields,
 *   `http`, `error`), with automatic secret and content scrubbing.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

import {
  type Attributes,
  type Context,
  context as otelContext,
  propagation,
  ROOT_CONTEXT,
  type Span,
  type SpanContext,
  SpanKind,
  SpanStatusCode,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
  trace,
  TraceFlags,
} from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { type Resource, resourceFromAttributes } from "@opentelemetry/resources";
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  type IdGenerator,
  NodeTracerProvider,
  ParentBasedSampler,
  type ReadableSpan,
  type Sampler,
  type SpanProcessor,
  TraceIdRatioBasedSampler,
} from "@opentelemetry/sdk-trace-node";

export const SAFE_DOMAIN_KEYS: ReadonlySet<string> = new Set([
  "service",
  "caller_service",
  "principal_id",
  "task_id",
  "root_task_id",
  "parent_task_id",
  "space_id",
  "epoch",
  "session_id",
  "sandbox_id",
  "workflow_id",
  "launch_id",
  "approval_id",
  "question_id",
  "schedule_id",
  "playbook_id",
  "run_id",
  "tool",
  "role",
  "agent",
  "kind",
  "reason",
  "decision",
]);

const SAFE_METRIC_KEYS: ReadonlySet<string> = new Set([
  "tokens",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "prompt_tokens",
  "completion_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "max_tokens",
  "token_budget",
  "token_count",
  "body_bytes",
  "message_count",
]);

const SAFE_METRIC_SUFFIXES = ["_tokens", "_count", "_bytes", "_budget", "_ms"];

const SENSITIVE_KEY_RE =
  /(authorization|cookie|api_key|apikey|secret|password|passwd|private_key|ciphertext|nonce|signing_secret|broker_key|codec_key|access_token|refresh_token|id_token|auth_token|bearer|token|prompt|completion|messages|arguments|body)/i;

const DSN_PASSWORD_RE = /([a-zA-Z][a-zA-Z0-9+.\-]*:\/\/[^:\s/@]*:)[^@\s/]+(@)/g;
const WEBHOOK_PATH_RE = /(\/(?:webhookb2|webhooks|IncomingWebhook|hooks))\/[^\s"'?#]+/gi;
const URL_QUERY_IN_TEXT_RE = /(https?:\/\/[^\s"'<>)}\]?#]+)\?[^\s"'<>)}\]#]+/g;
const PG_DETAIL_LINE_RE = /((?:^|\\n)\s*(?:DETAIL|CONTEXT):\s*)[^\n\\]*/gim;
const PG_KEY_DETAIL_RE = /(Key\s*)\([^)]*\)=\([^)]*\)/gi;
const PG_FAILING_ROW_RE = /(Failing row contains\s*)\([^)]*\)/gi;
const PYDANTIC_INPUT_RE = /(input_value=).*?(?=,\s*input_type=|\])/gs;
const QUERY_SECRET_RE =
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|x-api-key|sig|signature|password|passwd|secret|token)=)[^&\s"']+/gi;

const SECRET_VALUE_RE =
  /(Bearer\s+[A-Za-z0-9._\-]{12,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}|(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}|sk-or-v1-[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_\-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9\-]{10,}|-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----)/g;

const W3C_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const UUID_SEG_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PREFIXED_ID_SEG_RE = /^[a-z]{1,6}_[A-Za-z0-9_\-]{6,}$/;
const NUMERIC_SEG_RE = /^\d+$/;
const OPAQUE_ID_SEG_RE = /^[A-Fa-f0-9]{16,}$|^[A-Za-z0-9_\-]{24,}$/;

const COLLECTION_SEGMENTS = new Set([
  "spaces", "tasks", "runs", "approvals", "questions", "artifacts", "messages", "principals",
  "workflows", "playbooks", "schedules", "diagrams", "grids", "monitors", "reviews", "scenarios",
  "files", "channels", "sources", "exports", "deliveries", "sessions", "sandboxes", "users",
  "notes", "launches", "connectors", "divisions", "items", "members", "documents", "packs",
  "checks", "entries", "groups", "ingest",
]);
const STATIC_SUBACTIONS = new Set([
  "search", "list", "create", "new", "activity", "claim", "sync", "export", "verify", "events",
  "config", "status", "healthz", "readyz", "live", "live-stream", "stream", "outbox", "inbox",
  "settings", "summary", "batch", "upload", "download", "preview", "all", "me", "mine", "default",
  "active", "open", "closed", "pending", "stats", "metrics", "catalog", "manifest", "models",
  "modes", "count", "templates", "template", "check-invite", "known", "page", "at-work",
  "check-tool-approval", "lost", "stopped", "read", "run", "from-source", "zip", "archive",
  "unarchive", "invite", "invites", "members", "permissions", "roles", "history", "drafts",
  "publish", "cancel", "steer", "decide", "decided", "answer", "answered", "trigger", "applied",
  "sections", "failed", "started", "done", "delivery", "evictions", "latest", "current", "schema", "my-connections",
]);

const URL_ATTR_KEYS = new Set(["http.url", "url.full"]);
const PATH_ATTR_KEYS = new Set(["url.path", "http.target"]);
const ALLOWED_GEN_AI_KEYS = new Set(["gen_ai.tool.name"]);
const DROP_SPAN_ATTR_KEYS = new Set([
  "url.query",
  "db.statement",
  "db.query.text",
  "http.request.body",
  "http.response.body",
]);
const DROP_EVENT_ATTR_KEYS = new Set(["exception.message", "exception.stacktrace"]);
const SAFE_STATUS_DESC_RE = /^(?:HTTP \d{3}|[A-Za-z_][A-Za-z0-9_.]*)$/;
const EXC_TYPE_PREFIX_RE =
  /^([A-Za-z_][A-Za-z0-9_.]*Error|[A-Za-z_][A-Za-z0-9_.]*Exception|[A-Za-z_][A-Za-z0-9_.]*Violation|[A-Za-z_][A-Za-z0-9_.]*Failure)\s*:/;

export class XRayCompatibleIdGenerator implements IdGenerator {
  generateTraceId(): string {
    const epochHex = (Math.floor(Date.now() / 1000) >>> 0).toString(16).padStart(8, "0");
    let randHex = randomBytes(12).toString("hex");
    if (/^0+$/.test(randHex)) randHex = `${"0".repeat(23)}1`;
    return `${epochHex}${randHex}`;
  }

  generateSpanId(): string {
    let hex = randomBytes(8).toString("hex");
    if (/^0+$/.test(hex)) hex = `${"0".repeat(15)}1`;
    return hex;
  }
}

/**
 * Traceparent-only W3C Trace Context propagator (no W3C baggage, no `tracestate`).
 * Prevents untrusted payload smuggling while staying 100% W3C Trace Context compliant.
 */
class W3CTraceparentOnlyPropagator implements TextMapPropagator {
  fields(): string[] {
    return ["traceparent"];
  }

  inject(ctx: Context, carrier: unknown, setter: TextMapSetter): void {
    const sc = trace.getSpanContext(ctx);
    if (!sc || !sc.traceId || !sc.spanId || /^0+$/.test(sc.traceId) || /^0+$/.test(sc.spanId)) {
      return;
    }
    const flags = (sc.traceFlags & 0xff).toString(16).padStart(2, "0");
    setter.set(carrier, "traceparent", `00-${sc.traceId}-${sc.spanId}-${flags}`);
  }

  extract(ctx: Context, carrier: unknown, getter: TextMapGetter): Context {
    const raw = getter.get(carrier, "traceparent");
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (typeof val !== "string") return ctx;
    const m = W3C_RE.exec(val.trim().toLowerCase());
    if (!m) return ctx;
    const [, version, traceId, spanId, flagsHex] = m;
    if (version === "ff" || /^0+$/.test(traceId!) || /^0+$/.test(spanId!)) return ctx;
    const traceFlags = Number.parseInt(flagsHex!, 16) & TraceFlags.SAMPLED;
    return trace.setSpanContext(ctx, {
      traceId: traceId!,
      spanId: spanId!,
      traceFlags,
      isRemote: true,
    });
  }
}

export function normalizePath(path: string): string {
  if (!path) return "/";
  const clean = path.split("?")[0]!.split("#")[0]!;
  if (WEBHOOK_PATH_RE.test(clean)) {
    WEBHOOK_PATH_RE.lastIndex = 0;
    return clean.replace(WEBHOOK_PATH_RE, "$1/[REDACTED]");
  }
  const parts = clean.split("/");
  let prev = "";
  const out = parts.map((seg) => {
    if (!seg) return seg;
    const isId =
      UUID_SEG_RE.test(seg) ||
      PREFIXED_ID_SEG_RE.test(seg) ||
      NUMERIC_SEG_RE.test(seg) ||
      OPAQUE_ID_SEG_RE.test(seg) ||
      seg.startsWith("p:") ||
      (COLLECTION_SEGMENTS.has(prev) && !STATIC_SUBACTIONS.has(seg.toLowerCase()) && !seg.startsWith(":"));
    prev = isId ? ":id" : seg.toLowerCase();
    return isId ? ":id" : seg;
  });
  return out.join("/") || "/";
}

export function sanitizeUrl(rawUrl: string): string {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return `${parsed.protocol}//${hostPort}${normalizePath(parsed.pathname)}`;
  } catch {
    return "[INVALID_URL]";
  }
}

function isSafeKey(keyHint: string): boolean {
  const lk = keyHint.toLowerCase();
  if (SAFE_DOMAIN_KEYS.has(lk) || SAFE_METRIC_KEYS.has(lk)) return true;
  const tail = lk.includes(".") ? lk.slice(lk.lastIndexOf(".") + 1) : lk;
  if (SAFE_DOMAIN_KEYS.has(tail) || SAFE_METRIC_KEYS.has(tail)) return true;
  return SAFE_METRIC_SUFFIXES.some((s) => tail.endsWith(s));
}

export function scrubText(text: string): string {
  return text
    .replace(DSN_PASSWORD_RE, "$1[REDACTED]$2")
    .replace(WEBHOOK_PATH_RE, "$1/[REDACTED]")
    .replace(URL_QUERY_IN_TEXT_RE, "$1?[REDACTED]")
    .replace(PG_DETAIL_LINE_RE, "$1[REDACTED]")
    .replace(PG_KEY_DETAIL_RE, "$1([REDACTED])=([REDACTED])")
    .replace(PG_FAILING_ROW_RE, "$1([REDACTED])")
    .replace(PYDANTIC_INPUT_RE, "$1[REDACTED]")
    .replace(QUERY_SECRET_RE, "$1[REDACTED]")
    .replace(SECRET_VALUE_RE, "[REDACTED]");
}

export function scrubValue(value: unknown, keyHint = ""): unknown {
  if (keyHint && !isSafeKey(keyHint) && SENSITIVE_KEY_RE.test(keyHint)) {
    return "[REDACTED]";
  }
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubValue(v, k);
    }
    return out;
  }
  return scrubText(String(value));
}

function sanitizeStatusMessage(msg: string): string {
  const s = msg.trim();
  if (!s) return "";
  if (SAFE_STATUS_DESC_RE.test(s)) return s;
  const m = EXC_TYPE_PREFIX_RE.exec(s);
  if (m) return m[1]!;
  return "Error";
}

export function sanitizeReadableSpan(span: ReadableSpan): ReadableSpan {
  const rawAttrs = (span.attributes ?? {}) as Record<string, unknown>;
  const cleanAttrs: Attributes = {};
  for (const [k, v] of Object.entries(rawAttrs)) {
    if (DROP_SPAN_ATTR_KEYS.has(k) || (k.startsWith("gen_ai.") && !ALLOWED_GEN_AI_KEYS.has(k))) continue;
    if (URL_ATTR_KEYS.has(k) && typeof v === "string") {
      cleanAttrs[k] = sanitizeUrl(v);
      continue;
    }
    if (PATH_ATTR_KEYS.has(k) && typeof v === "string") {
      cleanAttrs[k] = normalizePath(v);
      continue;
    }
    const clean = scrubValue(v, k);
    if (typeof clean === "string" || typeof clean === "number" || typeof clean === "boolean") {
      cleanAttrs[k] = clean;
    }
  }

  const cleanEvents = (span.events ?? []).map((ev) => {
    const evAttrs: Attributes = {};
    for (const [ek, evVal] of Object.entries((ev.attributes ?? {}) as Record<string, unknown>)) {
      if (DROP_EVENT_ATTR_KEYS.has(ek) || (ek.startsWith("gen_ai.") && !ALLOWED_GEN_AI_KEYS.has(ek))) continue;
      const clean = scrubValue(evVal, ek);
      if (typeof clean === "string") evAttrs[ek] = clean.slice(0, 500);
      else if (typeof clean === "number" || typeof clean === "boolean") evAttrs[ek] = clean;
    }
    return { ...ev, attributes: evAttrs };
  });

  const status =
    span.status?.code === SpanStatusCode.ERROR
      ? { ...span.status, message: sanitizeStatusMessage(span.status.message ?? "") }
      : span.status?.message
        ? { ...span.status, message: scrubText(span.status.message).slice(0, 250) }
        : span.status;

  return {
    name: scrubText(span.name),
    kind: span.kind,
    spanContext: () => span.spanContext(),
    ...(span.parentSpanContext ? { parentSpanContext: span.parentSpanContext } : {}),
    startTime: span.startTime,
    endTime: span.endTime,
    status,
    attributes: cleanAttrs,
    links: span.links ?? [],
    events: cleanEvents,
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope ?? { name: "conclave-agents" },
    droppedAttributesCount: span.droppedAttributesCount ?? 0,
    droppedEventsCount: span.droppedEventsCount ?? 0,
    droppedLinksCount: span.droppedLinksCount ?? 0,
  };
}

/**
 * Convert a Temporal `@temporalio/interceptors-opentelemetry` v1 workflow span
 * (`instrumentationLibrary`, `parentSpanId`) into an OTel SDK v2 `ReadableSpan`
 * (`instrumentationScope`, `parentSpanContext`, v2 `Resource`) and sanitize it.
 */
export function adaptV1WorkflowSpan(raw: unknown, resource: Resource): ReadableSpan {
  const s = (raw ?? {}) as Record<string, unknown>;
  const sc =
    typeof s.spanContext === "function"
      ? (s.spanContext as () => SpanContext)()
      : (s.spanContext as SpanContext);
  const rawScope = (s.instrumentationScope ?? s.instrumentationLibrary ?? {
    name: "@temporalio/interceptor-workflow",
  }) as { name?: string; version?: string; schemaUrl?: string };
  const parentSpanId =
    typeof s.parentSpanId === "string" && s.parentSpanId && !/^0+$/.test(s.parentSpanId)
      ? s.parentSpanId
      : undefined;
  const parentSpanContext =
    (s.parentSpanContext as SpanContext | undefined) ??
    (parentSpanId && sc
      ? {
          traceId: sc.traceId,
          spanId: parentSpanId,
          traceFlags: sc.traceFlags,
          isRemote: true,
        }
      : undefined);

  const v2Span: ReadableSpan = {
    name: typeof s.name === "string" ? s.name : "workflow.span",
    kind: typeof s.kind === "number" ? (s.kind as SpanKind) : SpanKind.INTERNAL,
    spanContext: () => sc,
    ...(parentSpanContext ? { parentSpanContext } : {}),
    startTime: (s.startTime as ReadableSpan["startTime"]) ?? [0, 0],
    endTime: (s.endTime as ReadableSpan["endTime"]) ?? [0, 0],
    status: (s.status as ReadableSpan["status"]) ?? { code: SpanStatusCode.UNSET },
    attributes: (s.attributes as Attributes | undefined) ?? {},
    links: Array.isArray(s.links) ? (s.links as ReadableSpan["links"]) : [],
    events: Array.isArray(s.events) ? (s.events as ReadableSpan["events"]) : [],
    duration: (s.duration as ReadableSpan["duration"]) ?? [0, 0],
    ended: Boolean(s.ended ?? true),
    resource,
    instrumentationScope: {
      name: rawScope?.name || "@temporalio/interceptor-workflow",
      ...(rawScope?.version ? { version: rawScope.version } : {}),
      ...(rawScope?.schemaUrl ? { schemaUrl: rawScope.schemaUrl } : {}),
    },
    droppedAttributesCount: typeof s.droppedAttributesCount === "number" ? s.droppedAttributesCount : 0,
    droppedEventsCount: typeof s.droppedEventsCount === "number" ? s.droppedEventsCount : 0,
    droppedLinksCount: typeof s.droppedLinksCount === "number" ? s.droppedLinksCount : 0,
  };
  return sanitizeReadableSpan(v2Span);
}

class SanitizingSpanProcessor implements SpanProcessor {
  private inner: SpanProcessor;

  constructor(inner: SpanProcessor) {
    this.inner = inner;
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  onStart(span: Span, parentContext: Context): void {
    this.inner.onStart(span as unknown as Parameters<SpanProcessor["onStart"]>[0], parentContext);
  }

  onEnd(span: ReadableSpan): void {
    this.inner.onEnd(sanitizeReadableSpan(span));
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}

export function createWorkflowSpanProcessor(
  telemetry: Pick<TelemetryHandle, "spanProcessor" | "resource">,
): SpanProcessor {
  return {
    forceFlush: () => telemetry.spanProcessor.forceFlush(),
    onStart: () => undefined,
    onEnd: (v1OrV2Span: ReadableSpan) => {
      telemetry.spanProcessor.onEnd(adaptV1WorkflowSpan(v1OrV2Span, telemetry.resource));
    },
    shutdown: () => telemetry.spanProcessor.shutdown(),
  };
}

/** Create an isolated OTLP HTTP BatchSpanProcessor + Resource (used for worker export verification tests). */
export function createOtlpTestHandle(serviceName: string, url: string): Pick<TelemetryHandle, "spanProcessor" | "resource"> {
  const resource = resourceFromAttributes({ "service.name": serviceName });
  const exporter = new OTLPTraceExporter({ url, timeoutMillis: 2000 });
  const spanProcessor = new SanitizingSpanProcessor(
    new BatchSpanProcessor(exporter, { scheduledDelayMillis: 50, exportTimeoutMillis: 2000 }),
  );
  return { spanProcessor, resource };
}

export { SpanKind, SpanStatusCode };
export type DomainFields = Record<string, string | number | boolean | null | undefined>;

const domainStorage = new AsyncLocalStorage<Record<string, unknown>>();
const suppressStorage = new AsyncLocalStorage<boolean>();

let activeServiceName = process.env.OTEL_SERVICE_NAME ?? "conclave-agents";
let activeProvider: NodeTracerProvider | undefined;
let activeResource: Resource | undefined;
let activeSpanProcessor: SpanProcessor | undefined;
let shutdownHooksInstalled = false;

export function getServiceName(): string {
  return activeServiceName;
}

export function isTracingSuppressed(): boolean {
  return suppressStorage.getStore() === true;
}

/** Run `fn` with automatic client/poll span creation suppressed (used for idle background poll ticks). */
export function suppressTracing<T>(fn: () => T): T {
  return suppressStorage.run(true, fn);
}

export function bindDomainContext(fields: DomainFields): void {
  const store = domainStorage.getStore();
  const span = trace.getSpan(otelContext.active());
  const recording = Boolean(span?.isRecording());
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || !SAFE_DOMAIN_KEYS.has(k)) continue;
    const clean = scrubValue(v, k);
    if (store) store[k] = clean;
    if (recording && k !== "service") {
      if (typeof clean === "string" || typeof clean === "number" || typeof clean === "boolean") {
        span!.setAttribute(`conclave.${k}`, clean);
      }
    }
  }
}

export function withDomainContext<T>(fields: DomainFields, fn: () => T): T {
  const parent = domainStorage.getStore() ?? {};
  const next: Record<string, unknown> = { ...parent };
  const span = trace.getSpan(otelContext.active());
  const recording = Boolean(span?.isRecording());
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || !SAFE_DOMAIN_KEYS.has(k)) continue;
    const clean = scrubValue(v, k);
    next[k] = clean;
    if (recording && k !== "service") {
      if (typeof clean === "string" || typeof clean === "number" || typeof clean === "boolean") {
        span!.setAttribute(`conclave.${k}`, clean);
      }
    }
  }
  return domainStorage.run(next, fn);
}

export function currentTraceId(): string | undefined {
  const sc = trace.getSpan(otelContext.active())?.spanContext();
  if (!sc || !sc.traceId || /^0+$/.test(sc.traceId)) return undefined;
  return sc.traceId;
}

export function currentSpanId(): string | undefined {
  const sc = trace.getSpan(otelContext.active())?.spanContext();
  if (!sc || !sc.spanId || /^0+$/.test(sc.spanId)) return undefined;
  return sc.spanId;
}

export function traceparentForSpan(span: Span | undefined): string | undefined {
  const sc = span?.spanContext();
  if (!sc || !sc.traceId || !sc.spanId || /^0+$/.test(sc.traceId)) return undefined;
  const flags = sc.traceFlags.toString(16).padStart(2, "0");
  return `00-${sc.traceId}-${sc.spanId}-${flags}`;
}

export function traceIdFromTraceparent(tp?: string | null): string | undefined {
  if (!tp) return undefined;
  const m = W3C_RE.exec(tp.trim().toLowerCase());
  return m && !/^0+$/.test(m[2]!) ? m[2] : undefined;
}

export function currentTraceHeaders(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(otelContext.active(), carrier);
  return carrier.traceparent ? { traceparent: carrier.traceparent } : {};
}

export function injectTraceHeaders(headers?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...(headers ?? {}) };
  const existingLower = new Set(Object.keys(out).map((k) => k.toLowerCase()));
  const tp = currentTraceHeaders().traceparent;
  if (tp && !existingLower.has("traceparent")) out.traceparent = tp;
  return out;
}

export function extractTraceContext(
  carrier?: IncomingHttpHeaders | Record<string, string | string[] | null | undefined>,
): Context {
  if (!carrier) return ROOT_CONTEXT;
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(carrier)) {
    if (v === undefined || v === null) continue;
    const lk = k.toLowerCase();
    if (lk === "traceparent") {
      const val = Array.isArray(v) ? v[0] : v;
      if (typeof val === "string" && val.trim()) normalized.traceparent = val.trim();
    }
  }
  if (!normalized.traceparent) return ROOT_CONTEXT;
  return propagation.extract(ROOT_CONTEXT, normalized);
}

export function withExtractedContext<T>(
  carrier: IncomingHttpHeaders | Record<string, string | string[] | null | undefined> | undefined,
  fn: () => T,
): T {
  const ctx = extractTraceContext(carrier);
  if (ctx === ROOT_CONTEXT) return fn();
  return otelContext.with(ctx, fn);
}

function isCancellationError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || err.name === "CancelledFailure";
}

export function recordScrubbedException(span: Span, err: unknown): void {
  if (!span.isRecording() || isCancellationError(err)) return;
  const typeName = err instanceof Error ? err.name || "Error" : "Error";
  span.addEvent("exception", { "exception.type": typeName });
  span.setStatus({ code: SpanStatusCode.ERROR, message: typeName });
}

export async function startSpan<T>(
  name: string,
  opts: {
    kind?: SpanKind;
    attributes?: Attributes;
    parentCarrier?: IncomingHttpHeaders | Record<string, string | string[] | null | undefined>;
    domain?: DomainFields;
    tracerName?: string;
  },
  fn: (span: Span) => Promise<T> | T,
): Promise<T> {
  const tracer = trace.getTracer(opts.tracerName ?? "conclave-agents");
  const parentCtx = opts.parentCarrier ? extractTraceContext(opts.parentCarrier) : otelContext.active();
  const attrs: Attributes = { "conclave.service": activeServiceName, ...(opts.attributes ?? {}) };
  // Starting an explicit traced operation clears idle-poll suppression for its subtree.
  return suppressStorage.run(false, () =>
    tracer.startActiveSpan(name, { kind: opts.kind ?? SpanKind.INTERNAL, attributes: attrs }, parentCtx, async (span) => {
      const run = async () => {
        try {
          return await fn(span);
        } catch (err) {
          recordScrubbedException(span, err);
          throw err;
        } finally {
          span.end();
        }
      };
      return opts.domain ? withDomainContext(opts.domain, run) : run();
    }),
  );
}

export type TelemetryHandle = {
  provider: NodeTracerProvider;
  resource: Resource;
  spanProcessor: SpanProcessor;
  serviceName: string;
};

const noopSpanProcessor: SpanProcessor = {
  forceFlush: () => Promise.resolve(),
  onStart: () => undefined,
  onEnd: () => undefined,
  shutdown: () => Promise.resolve(),
};

function buildSampler(): Sampler {
  const mode = (process.env.OTEL_TRACES_SAMPLER ?? "parentbased_always_on").trim().toLowerCase();
  const rawRatio = Number(process.env.OTEL_TRACES_SAMPLER_ARG ?? "1");
  const ratio = Number.isFinite(rawRatio) ? Math.max(0, Math.min(1, rawRatio)) : 1;
  if (mode === "always_on") return new AlwaysOnSampler();
  if (mode === "traceidratio") return new TraceIdRatioBasedSampler(ratio);
  if (mode === "parentbased_traceidratio") return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
  return new ParentBasedSampler({ root: new AlwaysOnSampler() });
}

export function initTelemetry(defaultServiceName: string): TelemetryHandle {
  const serviceName = process.env.OTEL_SERVICE_NAME || defaultServiceName;
  activeServiceName = serviceName;

  if (activeProvider && activeResource && activeSpanProcessor) {
    return {
      provider: activeProvider,
      resource: activeResource,
      spanProcessor: activeSpanProcessor,
      serviceName,
    };
  }

  const resource = resourceFromAttributes({
    "service.name": serviceName,
    "service.namespace": process.env.OTEL_SERVICE_NAMESPACE ?? "conclave",
  });
  const spanProcessors: SpanProcessor[] = [];
  let primaryProcessor: SpanProcessor = noopSpanProcessor;
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    const exporter = new OTLPTraceExporter({ timeoutMillis: 1500 });
    primaryProcessor = new SanitizingSpanProcessor(
      new BatchSpanProcessor(exporter, {
        scheduledDelayMillis: 1000,
        exportTimeoutMillis: 1500,
      }),
    );
    spanProcessors.push(primaryProcessor);
  }
  const provider = new NodeTracerProvider({
    resource,
    sampler: buildSampler(),
    idGenerator: new XRayCompatibleIdGenerator(),
    spanProcessors,
  });
  provider.register({
    propagator: new W3CTraceparentOnlyPropagator(),
  });

  activeProvider = provider;
  activeResource = resource;
  activeSpanProcessor = primaryProcessor;

  if (!shutdownHooksInstalled) {
    shutdownHooksInstalled = true;
    const flushOnExit = () => {
      void shutdownTelemetry();
    };
    process.once("beforeExit", flushOnExit);
  }

  return { provider, resource, spanProcessor: primaryProcessor, serviceName };
}

export async function shutdownTelemetry(): Promise<void> {
  const p = activeProvider;
  if (!p) return;
  try {
    await p.forceFlush();
  } catch {
    // ignore flush errors during shutdown
  }
  try {
    await p.shutdown();
  } catch {
    // ignore shutdown errors
  }
}

// ------------------------------------------------------------------ Structured JSON Logging

type LogLevel = "DEBUG" | "INFO" | "WARNING" | "ERROR";
const LEVEL_NUM: Record<LogLevel, number> = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 };

function minLogLevel(): number {
  const raw = (process.env.LOG_LEVEL ?? "INFO").toUpperCase();
  if (raw === "WARN") return LEVEL_NUM.WARNING;
  return LEVEL_NUM[raw as LogLevel] ?? LEVEL_NUM.INFO;
}

function serializeError(err: unknown): Record<string, string> | undefined {
  if (!err) return undefined;
  if (err instanceof Error) {
    const frames = err.stack
      ? err.stack
          .split("\n")
          .filter((line) => /^\s+at\s/.test(line))
          .join("\n")
      : "";
    return {
      type: err.name || "Error",
      message: scrubText(err.message).slice(0, 500),
      ...(frames ? { stack: scrubText(frames).slice(0, 4000) } : {}),
    };
  }
  return { type: "Error", message: scrubText(String(err)).slice(0, 500) };
}

function writeLog(
  level: LogLevel,
  loggerName: string,
  msg: string,
  extra?: {
    event?: string;
    http?: Record<string, unknown>;
    error?: unknown;
    fields?: Record<string, unknown>;
  },
): void {
  if (LEVEL_NUM[level] < minLogLevel()) return;
  const ctx = domainStorage.getStore() ?? {};
  const sc = trace.getSpan(otelContext.active())?.spanContext();
  const hasTrace = Boolean(sc && sc.traceId && !/^0+$/.test(sc.traceId));

  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    service: (typeof ctx.service === "string" && ctx.service) || activeServiceName,
    logger: loggerName,
  };
  if (extra?.event) record.event = extra.event;
  record.msg = scrubText(msg);
  if (hasTrace && sc) {
    record.trace_id = sc.traceId;
    record.span_id = sc.spanId;
    record.trace_flags = sc.traceFlags.toString(16).padStart(2, "0");
    if (sc.traceId.length === 32) {
      record.xray_trace_id = `1-${sc.traceId.slice(0, 8)}-${sc.traceId.slice(8)}`;
    }
  }
  for (const [k, v] of Object.entries(ctx)) {
    if (k !== "service" && v !== undefined && v !== null && !(k in record)) {
      record[k] = v;
    }
  }
  if (extra?.fields) {
    for (const [k, v] of Object.entries(extra.fields)) {
      if (v !== undefined && v !== null && !(k in record)) {
        record[k] = scrubValue(v, k);
      }
    }
  }
  if (extra?.http) record.http = scrubValue(extra.http);
  if (extra?.error) record.error = serializeError(extra.error);

  const fmt = (process.env.CONCLAVE_LOG_FORMAT ?? "").trim().toLowerCase();
  if (fmt === "pretty" && process.stderr.isTTY) {
    const t = String(record.ts).slice(11, 23);
    const tr = record.trace_id ? ` tr=${String(record.trace_id).slice(0, 12)}` : "";
    const sp = record.span_id ? ` sp=${String(record.span_id).slice(0, 8)}` : "";
    const ev = record.event ? ` ${String(record.event)}` : "";
    process.stderr.write(`${t} ${level.slice(0, 3)} [${record.service}]${tr}${sp}${ev} ${record.msg}\n`);
    return;
  }
  process.stderr.write(`${JSON.stringify(record)}\n`);
}

export type StructuredLogger = {
  debug: (msg: string, extra?: { event?: string; fields?: Record<string, unknown>; http?: Record<string, unknown> }) => void;
  info: (msg: string, extra?: { event?: string; fields?: Record<string, unknown>; http?: Record<string, unknown> }) => void;
  warn: (msg: string, extra?: { event?: string; fields?: Record<string, unknown>; error?: unknown; http?: Record<string, unknown> }) => void;
  error: (msg: string, extra?: { event?: string; fields?: Record<string, unknown>; error?: unknown; http?: Record<string, unknown> }) => void;
};

export function createLogger(loggerName: string): StructuredLogger {
  return {
    debug: (msg, extra) => writeLog("DEBUG", loggerName, msg, extra),
    info: (msg, extra) => writeLog("INFO", loggerName, msg, extra),
    warn: (msg, extra) => writeLog("WARNING", loggerName, msg, extra),
    error: (msg, extra) => writeLog("ERROR", loggerName, msg, extra),
  };
}
