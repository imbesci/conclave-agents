import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { makeWorkflowExporter } from "@temporalio/interceptors-opentelemetry/lib/worker";
import { describe, expect, it } from "vitest";
import {
  createOtlpTestHandle,
  createWorkflowSpanProcessor,
  SpanKind,
  SpanStatusCode,
} from "@conclave/harness";

describe("worker Temporal v1 workflow span -> OTel v2 OTLP export (C1)", () => {
  it("exports mixed Temporal v1 workflow spans and v2 activity spans to a real HTTP OTLP collector", async () => {
    const receivedBodies: string[] = [];
    const collector = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedBodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((r) => collector.listen(0, "127.0.0.1", r));
    const collectorPort = (collector.address() as AddressInfo).port;
    const otlpHandle = createOtlpTestHandle(
      "conclave-agents-worker-test",
      `http://127.0.0.1:${collectorPort}/v1/traces`,
    );

    try {
      const wfProcessor = createWorkflowSpanProcessor(otlpHandle);
      const sink = makeWorkflowExporter(
        wfProcessor as unknown as Parameters<typeof makeWorkflowExporter>[0],
        otlpHandle.resource as unknown as Parameters<typeof makeWorkflowExporter>[1],
      );

      // 1. Temporal v1 workflow-shaped span (instrumentationLibrary + parentSpanId, NO instrumentationScope)
      const traceId = "6952be24aa11bb22cc33dd44ee55ff66";
      const parentSpanId = "1122334455667788";
      const wfSpanId = "aabbccddeeff0011";
      sink.export.fn(
        { workflowId: "conclave-task-t_1", runId: "run_1", workflowType: "agentTask" } as never,
        [
          {
            name: "RunWorkflow:agentTask",
            kind: SpanKind.SERVER,
            spanContext: { traceId, spanId: wfSpanId, traceFlags: 1 },
            parentSpanId,
            startTime: [1700000000, 0],
            endTime: [1700000001, 0],
            duration: [1, 0],
            ended: true,
            status: { code: SpanStatusCode.OK },
            attributes: { "http.url": "https://hook.test/webhookb2/SECRET/IncomingWebhook/KEY?q=secret" },
            links: [],
            events: [],
            droppedAttributesCount: 0,
            droppedEventsCount: 0,
            droppedLinksCount: 0,
            instrumentationLibrary: { name: "@temporalio/interceptor-workflow", version: "1.28.0" },
          } as never,
        ],
      );

      // 2. OTel SDK v2 activity-shaped span in the exact same BatchSpanProcessor batch
      otlpHandle.spanProcessor.onEnd({
        name: "RunActivity:activateTask",
        kind: SpanKind.INTERNAL,
        spanContext: () => ({ traceId, spanId: "9988776655443322", traceFlags: 1 }),
        parentSpanContext: { traceId, spanId: wfSpanId, traceFlags: 1, isRemote: false },
        startTime: [1700000000, 500000000],
        endTime: [1700000001, 0],
        duration: [0, 500000000],
        ended: true,
        status: { code: SpanStatusCode.ERROR, message: "HTTPStatusError: Client error '403' for url 'https://crm.test/search?q=PROJECT-FALCON'" },
        attributes: { "conclave.task_id": "t_1", "gen_ai.tool.name": "crm.search", "gen_ai.prompt": "SECRET PROMPT" },
        links: [],
        events: [
          {
            name: "exception",
            time: [1700000001, 0],
            attributes: {
              "exception.type": "HTTPStatusError",
              "exception.message": "url https://crm.test/search?q=PROJECT-FALCON",
              "exception.stacktrace": "Error: SECRET\n at handler",
            },
          },
        ],
        resource: otlpHandle.resource,
        instrumentationScope: { name: "@temporalio/interceptor-activity", version: "1.28.0" },
        droppedAttributesCount: 0,
        droppedEventsCount: 0,
        droppedLinksCount: 0,
      });

      await otlpHandle.spanProcessor.forceFlush();
      expect(receivedBodies.length).toBeGreaterThanOrEqual(1);
      const joined = receivedBodies.join("\n");
      expect(joined).toContain("RunWorkflow:agentTask");
      expect(joined).toContain("RunActivity:activateTask");
      expect(joined).toContain("@temporalio/interceptor-workflow");
      expect(joined).toContain(parentSpanId);
      expect(joined).toContain("crm.search");
      expect(joined).not.toContain("SECRET");
      expect(joined).not.toContain("q=secret");
      expect(joined).not.toContain("PROJECT-FALCON");
      expect(joined).not.toContain("SECRET PROMPT");
    } finally {
      await otlpHandle.spanProcessor.shutdown();
      await new Promise<void>((r) => collector.close(() => r()));
    }
  });
});
