/**
 * The agent worker: registers agent definitions with core, then runs task workflows and harness activations.
 * Configuration comes from the environment (see the README).
 */
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  makeWorkflowExporter,
  OpenTelemetryActivityInboundInterceptor,
  OpenTelemetryActivityOutboundInterceptor,
} from "@temporalio/interceptors-opentelemetry/lib/worker";
import { NativeConnection, Runtime, Worker, type Logger, type LogLevel, type LogMetadata } from "@temporalio/worker";
import { registerAgents } from "@conclave/agent-defs/register";
import {
  CoreClient,
  createConclaveModels,
  createLogger,
  createWorkflowSpanProcessor,
  initTelemetry,
  McpBridge,
  PgState,
  shutdownTelemetry,
} from "@conclave/harness";

import { configureActivities } from "./activities.ts";
import * as activities from "./activities.ts";
import { createDataConverter, destroyPayloadCodec } from "./codec.ts";
import {
  reconcilePlaybookSchedules,
  TASK_QUEUE,
  temporalClient,
} from "./index.ts";

const log = createLogger("conclave.agents.worker");
const temporalRuntimeLog = createLogger("conclave.temporal.runtime");
let runtimeLoggerInstalled = false;

function installTemporalRuntimeLogger(): void {
  if (runtimeLoggerInstalled) return;
  runtimeLoggerInstalled = true;
  const emit = (level: LogLevel, message: string, meta?: LogMetadata) => {
    const fields: Record<string, unknown> = {};
    let errObj: unknown;
    if (meta && typeof meta === "object") {
      for (const [k, v] of Object.entries(meta)) {
        if (k === "error" || k === "err") {
          errObj = v;
        } else {
          fields[k] = v;
        }
      }
    }
    const extra = {
      event: "temporal.runtime",
      ...(Object.keys(fields).length ? { fields } : {}),
      ...(errObj !== undefined ? { error: errObj } : {}),
    };
    if (level === "ERROR") temporalRuntimeLog.error(message, extra);
    else if (level === "WARN") temporalRuntimeLog.warn(message, extra);
    else if (level === "INFO") temporalRuntimeLog.info(message, extra);
    else temporalRuntimeLog.debug(message, extra);
  };
  const logger: Logger = {
    log: emit,
    trace: (m, meta) => emit("TRACE", m, meta),
    debug: (m, meta) => emit("DEBUG", m, meta),
    info: (m, meta) => emit("INFO", m, meta),
    warn: (m, meta) => emit("WARN", m, meta),
    error: (m, meta) => emit("ERROR", m, meta),
  };
  try {
    Runtime.install({
      logger,
      telemetryOptions: {
        logging: { forward: {} },
      },
    });
  } catch {
    // Runtime was already installed (e.g., by test harness).
  }
}
const require = createRequire(import.meta.url);
const WORKFLOW_OTEL_INTERCEPTORS = require.resolve(
  "@temporalio/interceptors-opentelemetry/lib/workflow-interceptors",
);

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
  const telemetry = initTelemetry("conclave-agents-worker");
  installTemporalRuntimeLogger();
  const core = new CoreClient();
  const registered = await registerAgents(core.sessionUrl, core.headers());
  log.info("registered agent definitions", {
    event: "worker.agents_registered",
    fields: { count: Array.isArray(registered) ? registered.length : undefined },
  });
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
    log.info(`reconciled ${synced.length} playbook schedule(s)`, {
      event: "worker.schedules_reconciled",
      fields: { count: synced.length },
    });
  } catch (err) {
    log.warn("schedule reconciliation warning (will retry on API sync)", {
      event: "worker.schedules_reconcile_warn",
      error: err,
    });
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
    interceptors: {
      workflowModules: [WORKFLOW_OTEL_INTERCEPTORS],
      activity: [
        (ctx) => ({
          inbound: new OpenTelemetryActivityInboundInterceptor(ctx),
          outbound: new OpenTelemetryActivityOutboundInterceptor(ctx),
        }),
      ],
    },
    sinks: {
      exporter: makeWorkflowExporter(
        createWorkflowSpanProcessor(telemetry) as unknown as Parameters<typeof makeWorkflowExporter>[0],
        telemetry.resource as unknown as Parameters<typeof makeWorkflowExporter>[1],
      ),
    },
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
  log.info(`conclave worker started on task queue ${TASK_QUEUE}`, {
    event: "worker.started",
    fields: { task_queue: TASK_QUEUE },
  });
  try {
    await worker.run();
  } finally {
    destroyPayloadCodec();
    health?.close();
    await shutdownTelemetry();
  }
}
