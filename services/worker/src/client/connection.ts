import { createLogger } from "@conclave/harness";
import { Client, Connection } from "@temporalio/client";
import { OpenTelemetryWorkflowClientInterceptor } from "@temporalio/interceptors-opentelemetry";
import { createDataConverter } from "../codec/create.ts";

export const workerClientLog = createLogger("conclave.agents.worker_client");
export async function temporalClient(
  address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
): Promise<Client> {
  const connection = await Connection.connect({ address });
  return new Client({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE ?? "default",
    dataConverter: createDataConverter(),
    interceptors: {
      workflow: [new OpenTelemetryWorkflowClientInterceptor()],
    },
  });
}
