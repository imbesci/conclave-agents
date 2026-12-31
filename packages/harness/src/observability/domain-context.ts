import { context as otelContext, trace } from "@opentelemetry/api";
import { AsyncLocalStorage } from "node:async_hooks";

import { SAFE_DOMAIN_KEYS } from "./safe-keys.ts";
import { scrubValue } from "./scrubbing.ts";

export type DomainFields = Record<string, string | number | boolean | null | undefined>;
export const domainStorage = new AsyncLocalStorage<Record<string, unknown>>();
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
