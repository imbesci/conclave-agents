import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { type Resource, resourceFromAttributes } from "@opentelemetry/resources";
import {
  NodeTracerProvider,
  type SpanProcessor,
  type Sampler,
  AlwaysOnSampler,
  TraceIdRatioBasedSampler,
  ParentBasedSampler,
  BatchSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import { XRayCompatibleIdGenerator, W3CTraceparentOnlyPropagator } from "./propagation.ts";
import { SanitizingSpanProcessor } from "./span-processors.ts";
import { tracing } from "./tracing-state.ts";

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
  if (mode === "parentbased_traceidratio")
    return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
  return new ParentBasedSampler({ root: new AlwaysOnSampler() });
}

export function initTelemetry(defaultServiceName: string): TelemetryHandle {
  const serviceName = process.env.OTEL_SERVICE_NAME || defaultServiceName;
  tracing.serviceName = serviceName;

  if (tracing.provider && tracing.resource && tracing.spanProcessor) {
    return {
      provider: tracing.provider,
      resource: tracing.resource,
      spanProcessor: tracing.spanProcessor,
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

  tracing.provider = provider;
  tracing.resource = resource;
  tracing.spanProcessor = primaryProcessor;

  if (!tracing.shutdownHooksInstalled) {
    tracing.shutdownHooksInstalled = true;
    const flushOnExit = () => {
      void shutdownTelemetry();
    };
    process.once("beforeExit", flushOnExit);
  }

  return { provider, resource, spanProcessor: primaryProcessor, serviceName };
}

export async function shutdownTelemetry(): Promise<void> {
  const p = tracing.provider;
  if (!p) return;
  try {
    await p.forceFlush();
  } catch {}
  try {
    await p.shutdown();
  } catch {}
}
