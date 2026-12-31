import { startSpan, traceparentForSpan, currentTraceId, SpanKind, SpanStatusCode } from "@conclave/harness";
import type { IncomingMessage, ServerResponse } from "node:http";
import { httpLog } from "./log.ts";

export function respondInSpan({
  req,
  res,
  method,
  t0,
  caller,
  route,
  handle,
}: {
  req: IncomingMessage;
  res: ServerResponse<IncomingMessage> & { req: IncomingMessage };
  method: string;
  t0: number;
  caller: string | undefined;
  route: string;
  handle: () => Promise<void>;
}) {
  void startSpan(
    `${method} ${route}`,
    {
      kind: SpanKind.SERVER,
      parentCarrier: req.headers,
      attributes: {
        "http.request.method": method,
        ...(route !== "<unmatched>" ? { "http.route": route, "url.path": route } : {}),
        ...(caller ? { "conclave.caller_service": caller } : {}),
      },
      domain: caller ? { caller_service: caller } : {},
      tracerName: "conclave-agents.api",
    },
    async (span) => {
      const tp = traceparentForSpan(span);
      if (tp) res.setHeader("traceparent", tp);
      const tid = currentTraceId();
      if (tid) res.setHeader("x-trace-id", tid);
      await handle();
      const status = res.statusCode || 200;
      span.setAttribute("http.response.status_code", status);
      if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}` });
      const durMs = Math.round((performance.now() - t0) * 100) / 100;
      const logFn =
        status >= 500 ? httpLog.error : status >= 400 || durMs >= 2000 ? httpLog.warn : httpLog.info;
      logFn(`${method} ${route} -> ${status} (${durMs}ms)`, {
        event: "http.request",
        http: { method, path: route, status, duration_ms: durMs },
      });
    },
  );
}
