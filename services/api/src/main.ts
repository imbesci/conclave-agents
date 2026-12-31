import { CoreClient, initTelemetry, McpBridge, PgState, shutdownTelemetry } from "@conclave/harness";
import { temporalClient } from "@conclave/worker";

import { runLauncher } from "./loops/launcher.ts";
import { runLostSweep } from "./loops/lost-sweep.ts";
import { runScheduleSync } from "./loops/schedule-sync.ts";
import { runStopSweep } from "./loops/stop-sweep.ts";
import { runSupervisor } from "./loops/supervisor.ts";
import { apiLog } from "./http/log.ts";
import { callerCheck } from "./auth/caller-check.ts";
import { createApi } from "./http/server.ts";

if (import.meta.main) {
  initTelemetry("conclave-agents-api");
  const state_ = new PgState();
  await state_.migrate();
  const core = new CoreClient();
  const temporal = await temporalClient();
  const stopLoops = [
    runLauncher(core, temporal, state_),
    runStopSweep(core, temporal),
    runLostSweep(core, temporal),
    runSupervisor(core, temporal),
    runScheduleSync(core, temporal, state_),
  ];
  const server = createApi({
    core,
    temporal,
    parks: state_,
    steps: state_,
    steers: state_,
    bridge: new McpBridge(),
    checkCaller: callerCheck(),
  });
  const port = Number(process.env.PORT ?? 8401);
  server.listen(port, process.env.HOST ?? "127.0.0.1", () =>
    apiLog.info(`agents api listening on :${port}`, { event: "api.started", fields: { port } }),
  );
  const stop = () => {
    for (const stopLoop of stopLoops) stopLoop();
    const forceExit = setTimeout(() => process.exit(0), 5_000);
    forceExit.unref();
    server.close(() => {
      void shutdownTelemetry().finally(() => {
        clearTimeout(forceExit);
        process.exit(0);
      });
    });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
