import { context as otelContext, trace } from "@opentelemetry/api";
import { domainStorage } from "./domain-context.ts";
import { scrubText, scrubValue } from "./scrubbing.ts";
import { tracing } from "./tracing-state.ts";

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
    service: (typeof ctx.service === "string" && ctx.service) || tracing.serviceName,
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
  debug: (
    msg: string,
    extra?: { event?: string; fields?: Record<string, unknown>; http?: Record<string, unknown> },
  ) => void;
  info: (
    msg: string,
    extra?: { event?: string; fields?: Record<string, unknown>; http?: Record<string, unknown> },
  ) => void;
  warn: (
    msg: string,
    extra?: {
      event?: string;
      fields?: Record<string, unknown>;
      error?: unknown;
      http?: Record<string, unknown>;
    },
  ) => void;
  error: (
    msg: string,
    extra?: {
      event?: string;
      fields?: Record<string, unknown>;
      error?: unknown;
      http?: Record<string, unknown>;
    },
  ) => void;
};

export function createLogger(loggerName: string): StructuredLogger {
  return {
    debug: (msg, extra) => writeLog("DEBUG", loggerName, msg, extra),
    info: (msg, extra) => writeLog("INFO", loggerName, msg, extra),
    warn: (msg, extra) => writeLog("WARNING", loggerName, msg, extra),
    error: (msg, extra) => writeLog("ERROR", loggerName, msg, extra),
  };
}
