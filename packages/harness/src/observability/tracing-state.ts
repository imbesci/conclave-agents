import type { Resource } from "@opentelemetry/resources";
import type { NodeTracerProvider, SpanProcessor } from "@opentelemetry/sdk-trace-node";
import { AsyncLocalStorage } from "node:async_hooks";

export const suppressStorage = new AsyncLocalStorage<boolean>();
export const tracing: {
  serviceName: string;
  provider?: NodeTracerProvider;
  resource?: Resource;
  spanProcessor?: SpanProcessor;
  shutdownHooksInstalled: boolean;
} = {
  serviceName: process.env.OTEL_SERVICE_NAME ?? "conclave-agents",
  shutdownHooksInstalled: false,
};

export function getServiceName(): string {
  return tracing.serviceName;
}

export function isTracingSuppressed(): boolean {
  return suppressStorage.getStore() === true;
}

export function suppressTracing<T>(fn: () => T): T {
  return suppressStorage.run(true, fn);
}
