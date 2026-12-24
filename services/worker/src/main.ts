/**
 * The agent worker: registers agent definitions with core, then runs task workflows and harness activations.
 * Configuration comes from the environment (see the README).
 */
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  NodeTracerProvider,
} from "@opentelemetry/sdk-trace-node";
import { NativeConnection, Worker } from "@temporalio/worker";
import { registerAgents } from "@conclave/agent-defs/register";
import {
  CoreClient,
  createConclaveModels,
  McpBridge,
  PgState,
} from "@conclave/harness";

import { configureActivities } from "./activities.ts";
import * as activities from "./activities.ts";
import { createDataConverter } from "./codec.ts";
import {
  reconcilePlaybookSchedules,
  TASK_QUEUE,
  temporalClient,
} from "./index.ts";

function setupTracing(): void {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      "service.name": process.env.OTEL_SERVICE_NAME ?? "conclave-agents-worker",
    }),
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())],
  });
  provider.register();
  trace.getTracer("conclave-agents");
}

function startHealthServer(port: number) {
  let ready = false;
  const server = createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === "/readyz") {
      res.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
      res.end(ready ? '{"ok":true}' : '{"ok":false}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, process.env.HOST ?? "127.0.0.1");
  return {
    markReady: () => {
      ready = true;
    },
    close: () => server.close(),
  };
}

export async function startWorker(): Promise<Worker> {
  setupTracing();
  const core = new CoreClient();
  console.log(
    "registered",
    await registerAgents(core.sessionUrl, core.headers()),
  );
  const state = new PgState();
  await state.migrate();
  configureActivities({
    core,
    bridge: new McpBridge(),
    models: createConclaveModels(),
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    harnessDir: process.env.CONCLAVE_HARNESS_DIR ?? ".conclave/harness",
  });
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
  });
  // Sync declarative playbook schedules from conclave-core into Temporal Schedules at startup.
  // Serialized via a Postgres advisory lock across replicas and always closes the temporary gRPC connection (H6).
  let tClient: Awaited<ReturnType<typeof temporalClient>> | undefined;
  try {
    tClient = await temporalClient(
      process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
    );
    const clientRef = tClient;
    const synced = await state.withAdvisoryLock(
      "conclave_agents_reconcile_schedules",
      () => reconcilePlaybookSchedules(clientRef, core),
    );
    console.log(
      "reconciled playbook schedules:",
      synced.map((s) => `${s.schedule_id} (paused=${s.paused})`),
    );
  } catch (err) {
    console.warn("schedule reconciliation warning (will retry on API sync):", err);
  } finally {
    await tClient?.connection.close().catch(() => undefined);
  }
  return Worker.create({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE ?? "default",
    taskQueue: TASK_QUEUE,
    workflowsPath: fileURLToPath(new URL("./workflows.ts", import.meta.url)),
    activities,
    dataConverter: createDataConverter(),
    maxConcurrentActivityTaskExecutions: Number(
      process.env.CONCLAVE_MAX_ACTIVATIONS ?? 20,
    ),
  });
}

if (import.meta.main) {
  const healthPort = process.env.CONCLAVE_WORKER_HEALTH_PORT
    ? Number(process.env.CONCLAVE_WORKER_HEALTH_PORT)
    : undefined;
  const health = healthPort ? startHealthServer(healthPort) : undefined;
  const worker = await startWorker();
  health?.markReady();
  console.log(`conclave worker on task queue ${TASK_QUEUE}`);
  try {
    await worker.run();
  } finally {
    health?.close();
  }
}
