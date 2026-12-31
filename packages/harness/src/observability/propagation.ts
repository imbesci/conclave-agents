import {
  type Context,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
  trace,
  TraceFlags,
} from "@opentelemetry/api";
import type { IdGenerator } from "@opentelemetry/sdk-trace-node";
import { randomBytes } from "node:crypto";
import { W3C_RE } from "./url-segments.ts";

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
export class W3CTraceparentOnlyPropagator implements TextMapPropagator {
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
