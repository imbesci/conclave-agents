import {
  type Attributes,
  context as otelContext,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import type { IncomingHttpHeaders } from "node:http";
import { type DomainFields, withDomainContext } from "./domain-context.ts";
import { extractTraceContext } from "./trace-headers.ts";
import { tracing, suppressStorage } from "./tracing-state.ts";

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
  const attrs: Attributes = { "conclave.service": tracing.serviceName, ...(opts.attributes ?? {}) };
  return suppressStorage.run(false, () =>
    tracer.startActiveSpan(
      name,
      { kind: opts.kind ?? SpanKind.INTERNAL, attributes: attrs },
      parentCtx,
      async (span) => {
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
      },
    ),
  );
}
