import { type Context, type Span } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { type SpanProcessor, type ReadableSpan, BatchSpanProcessor } from "@opentelemetry/sdk-trace-node";
import type { TelemetryHandle } from "./setup.ts";
import { sanitizeReadableSpan, adaptV1WorkflowSpan } from "./span-sanitizing.ts";

export class SanitizingSpanProcessor implements SpanProcessor {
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

export function createOtlpTestHandle(
  serviceName: string,
  url: string,
): Pick<TelemetryHandle, "spanProcessor" | "resource"> {
  const resource = resourceFromAttributes({ "service.name": serviceName });
  const exporter = new OTLPTraceExporter({ url, timeoutMillis: 2000 });
  const spanProcessor = new SanitizingSpanProcessor(
    new BatchSpanProcessor(exporter, { scheduledDelayMillis: 50, exportTimeoutMillis: 2000 }),
  );
  return { spanProcessor, resource };
}
