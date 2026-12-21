/**
 * Pi Durable's telemetry interface, on OpenTelemetry. Pi's spans (submit, each task phase, tool calls) and ours (each
 * MCP call, with the task, role, labels and status) land in one trace per input, which is what the "maze" view draws.
 * Pi's attributes carry ids and control metadata only, never messages or results.
 */
import type { SpanAttributes, SpanLink, SpanOptions, SpanStatus, TelemetryContext, TelemetrySpan } from "@earendil-works/pi-telemetry";
import {
  type Attributes,
  type Context,
  context as otel,
  propagation,
  ROOT_CONTEXT,
  type Span,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";

const contexts = new WeakMap<object, Context>();

function attrs(a: SpanAttributes | undefined): Attributes | undefined {
  if (!a) return undefined;
  const out: Attributes = {};
  for (const [k, v] of Object.entries(a)) if (v !== undefined) out[k] = v as Attributes[string];
  return out;
}

function makeContext(base: Context): TelemetryContext {
  const tracer = trace.getTracer("pi-durable");
  const ctx: TelemetryContext = {
    propagation: {
      inject(c) {
        const carrier: Record<string, string> = {};
        propagation.inject(contexts.get(c) ?? base, carrier);
        return Object.keys(carrier).length ? carrier : undefined;
      },
      extract(carrier) {
        return makeContext(carrier ? propagation.extract(ROOT_CONTEXT, carrier) : ROOT_CONTEXT);
      },
    },
    startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
      const links = (options.links ?? []).flatMap((l: SpanLink) => {
        const sc = trace.getSpanContext(contexts.get(l.context) ?? ROOT_CONTEXT);
        return sc ? [{ context: sc, attributes: attrs(l.attributes) }] : [];
      });
      return tracer.startActiveSpan(options.name, { attributes: attrs(options.attributes), links }, base, async (span) => {
        try {
          return await callback(wrap(span, trace.setSpan(base, span)));
        } finally {
          span.end();
        }
      });
    },
  };
  contexts.set(ctx, base);
  return ctx;
}

function wrap(span: Span, ctx: Context): TelemetrySpan {
  const inner = makeContext(ctx);
  const s: TelemetrySpan = {
    ...inner,
    startSpan: (o, cb) => otel.with(ctx, () => inner.startSpan(o, cb)),
    addLink(link) {
      const sc = trace.getSpanContext(contexts.get(link.context) ?? ROOT_CONTEXT);
      if (sc) span.addLink({ context: sc, attributes: attrs(link.attributes) });
    },
    addEvent(name, attributes) {
      span.addEvent(name, attrs(attributes));
    },
    setAttributes(attributes) {
      span.setAttributes(attrs(attributes) ?? {});
    },
    setStatus(status: SpanStatus) {
      span.setStatus(status.status === "ok" ? { code: SpanStatusCode.OK } : { code: SpanStatusCode.ERROR, message: status.error?.message });
    },
  };
  contexts.set(s, ctx);
  return s;
}

export function otelTelemetry(): TelemetryContext {
  return makeContext(otel.active());
}
