import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, type AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CoreClient,
  createLogger,
  currentTraceId,
  initTelemetry,
  injectTraceHeaders,
  normalizePath,
  scrubText,
  scrubValue,
  startSpan,
  suppressTracing,
  XRayCompatibleIdGenerator,
} from "@conclave/harness";

import { createApi } from "../src/main.ts";

describe("conclave-agents W3C observability", () => {
  let fakeCoreServer: ReturnType<typeof createServer>;
  let apiServer: ReturnType<typeof createServer>;
  let apiUrl: string;
  let apiPort: number;
  let corePort: number;
  const seenHeaders: Record<string, string | string[] | undefined>[] = [];

  beforeAll(async () => {
    initTelemetry("conclave-agents-test");
    fakeCoreServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      seenHeaders.push({ ...req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ enabled_models: [], providers: [] }));
    });
    await new Promise<void>((r) => fakeCoreServer.listen(0, "127.0.0.1", r));
    corePort = (fakeCoreServer.address() as AddressInfo).port;
    const core = new CoreClient({
      sessionUrl: `http://127.0.0.1:${corePort}`,
      brokerUrl: `http://127.0.0.1:${corePort}`,
    });
    apiServer = createApi({
      core,
      temporal: {} as never,
      parks: {} as never,
      checkCaller: async () => true,
    });
    await new Promise<void>((r) => apiServer.listen(0, "127.0.0.1", r));
    apiPort = (apiServer.address() as AddressInfo).port;
    apiUrl = `http://127.0.0.1:${apiPort}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => apiServer.close(() => r()));
    await new Promise<void>((r) => fakeCoreServer.close(() => r()));
  });

  it("generates X-Ray-compatible 32-hex W3C trace IDs", () => {
    const gen = new XRayCompatibleIdGenerator();
    const tid = gen.generateTraceId();
    const sid = gen.generateSpanId();
    expect(tid).toMatch(/^[0-9a-f]{32}$/);
    expect(sid).toMatch(/^[0-9a-f]{16}$/);
    const epoch = parseInt(tid.slice(0, 8), 16);
    expect(Math.abs(epoch - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(5);
  });

  it("propagates W3C traceparent only (drops tracestate & baggage) from agents-api to CoreClient", async () => {
    seenHeaders.length = 0;
    const tid = "6952be24abcdef0123456789abcdef01";
    const tp = `00-${tid}-1122334455667788-01`;
    const r = await fetch(`${apiUrl}/v1/models`, {
      headers: {
        authorization: "Bearer dev",
        traceparent: tp,
        tracestate: "evil=$(id)",
        baggage: "k=v",
        "x-conclave-service": "edge",
      },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-trace-id")).toBe(tid);
    expect(r.headers.get("traceparent")?.startsWith(`00-${tid}-`)).toBe(true);
    expect(seenHeaders.length).toBeGreaterThan(0);
    const outTp = String(seenHeaders[0]!.traceparent ?? "");
    expect(outTp.startsWith(`00-${tid}-`)).toBe(true);
    expect(seenHeaders[0]!.tracestate).toBeUndefined();
    expect(seenHeaders[0]!.baggage).toBeUndefined();
  });

  it("H2: handles malformed HTTP request URL (GET //) with 400 without crashing agents-api", async () => {
    const rawResp = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port: apiPort }, () => {
        sock.write("GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      });
      let data = "";
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      sock.on("end", () => resolve(data));
      sock.on("error", reject);
    });
    expect(rawResp).toContain("400");
    const health = await fetch(`${apiUrl}/healthz`);
    expect(health.status).toBe(200);
  });

  it("M2/M3/M4: scrubs secrets, preserves token metrics, normalizes paths, and suppresses idle poll trace headers", async () => {
    const lines: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const log = createLogger("conclave.test");
      await startSpan("test.op", { domain: { task_id: "t_obs_1", space_id: "sp_obs" } }, async () => {
        const tid = currentTraceId();
        expect(tid).toMatch(/^[0-9a-f]{32}$/);
        expect(injectTraceHeaders().traceparent).toContain(tid!);
        log.info("secret Bearer supersecretTOKEN999999 AKIAIOSFODNN7EXAMPLE", {
          event: "test.event",
          fields: { input_tokens: 1500, output_tokens: 300, api_key: "raw-key" },
        });
      });
    } finally {
      process.stderr.write = origWrite;
    }

    expect(scrubText("Bearer supersecretTOKEN999999")).toBe("[REDACTED]");
    expect(scrubText("postgresql://user:pass123@db.internal:5432/app")).toBe(
      "postgresql://user:[REDACTED]@db.internal:5432/app",
    );
    expect(scrubValue(1500, "input_tokens")).toBe(1500);
    expect(scrubValue("secret", "access_token")).toBe("[REDACTED]");
    expect(normalizePath("/v1/tasks/t_abcdef123456/status")).toBe("/v1/tasks/:id/status");

    const rec = lines.map((l) => JSON.parse(l)).find((r) => r.event === "test.event");
    expect(rec).toBeDefined();
    expect(rec.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(rec.xray_trace_id).toBe(`1-${rec.trace_id.slice(0, 8)}-${rec.trace_id.slice(8)}`);
    expect(rec.span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(rec.input_tokens).toBe(1500);
    expect(rec.output_tokens).toBe(300);
    expect(rec.api_key).toBe("[REDACTED]");
    expect(rec.msg).not.toContain("supersecretTOKEN999999");
    expect(rec.msg).not.toContain("AKIAIOSFODNN7EXAMPLE");

    // Verify suppressTracing prevents idle poll CoreClient requests from creating/injecting root spans
    seenHeaders.length = 0;
    const core = new CoreClient({
      sessionUrl: `http://127.0.0.1:${corePort}`,
      brokerUrl: `http://127.0.0.1:${corePort}`,
    });
    await suppressTracing(() => core.runtimeConfig());
    expect(seenHeaders.length).toBe(1);
    expect(seenHeaders[0]!.traceparent).toBeUndefined();
  });
});
