import {
  type Context,
  context as otelContext,
  propagation,
  ROOT_CONTEXT,
  type Span,
  trace,
} from "@opentelemetry/api";
import type { IncomingHttpHeaders } from "node:http";
import { W3C_RE } from "./url-segments.ts";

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
