import { type Attributes, type SpanContext, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import type { Resource } from "@opentelemetry/resources";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-node";
import { scrubValue, scrubText } from "./scrubbing.ts";
import {
  SAFE_STATUS_DESC_RE,
  EXC_TYPE_PREFIX_RE,
  DROP_SPAN_ATTR_KEYS,
  ALLOWED_GEN_AI_KEYS,
  URL_ATTR_KEYS,
  PATH_ATTR_KEYS,
  DROP_EVENT_ATTR_KEYS,
} from "./span-attributes.ts";
import { sanitizeUrl, normalizePath } from "./urls.ts";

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
      if (DROP_EVENT_ATTR_KEYS.has(ek) || (ek.startsWith("gen_ai.") && !ALLOWED_GEN_AI_KEYS.has(ek)))
        continue;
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

export function adaptV1WorkflowSpan(raw: unknown, resource: Resource): ReadableSpan {
  const s = (raw ?? {}) as Record<string, unknown>;
  const sc =
    typeof s.spanContext === "function"
      ? (s.spanContext as () => SpanContext)()
      : (s.spanContext as SpanContext);
  const rawScope = (s.instrumentationScope ??
    s.instrumentationLibrary ?? {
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
