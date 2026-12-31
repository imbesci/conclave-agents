import { initTelemetry, CoreHttpError } from "@conclave/harness";
import { ScheduleNotFoundError } from "@temporalio/client";
import { createServer } from "node:http";
import { answerOpenRoutes } from "../routes/open.ts";
import { answerRunRoutes } from "../routes/runs.ts";
import { readTaskStart, startNewTask } from "../routes/starting.ts";
import { steerTask } from "../routes/steering.ts";
import { answerWorkflowRoutes } from "../routes/workflows.ts";
import type { Deps } from "./dependencies.ts";
import { send } from "./json.ts";
import { apiRouteTemplate } from "./route-names.ts";
import { respondInSpan } from "./tracing.ts";

export function createApi(deps: Deps) {
  initTelemetry("conclave-agents-api");
  return createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const t0 = performance.now();
    const caller =
      typeof req.headers["x-conclave-service"] === "string" ? req.headers["x-conclave-service"] : undefined;

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://x");
    } catch {
      send(res, 400, { detail: "invalid request URL" });
      return;
    }
    const route = apiRouteTemplate(method, url.pathname);

    const handle = async () => {
      try {
        if (url.pathname === "/healthz") return send(res, 200, { ok: true });
        if (!(await deps.checkCaller(req.headers.authorization)))
          return send(res, 401, { detail: "unauthenticated" });
        const parts = url.pathname.split("/").filter(Boolean);

        if (await answerOpenRoutes(deps, req, res, url)) return;
        if (req.method === "POST" && url.pathname === "/v1/runs") {
          const taskStart = await readTaskStart(req, res);
          if (!taskStart) return;
          const { b, role, mode, modelId, thinkingLevel } = taskStart;
          return await startNewTask({ deps, res, b, role, mode, modelId, thinkingLevel });
        }
        if (await answerRunRoutes({ deps, req, res, url, parts })) return;
        if (req.method === "POST" && parts[1] === "runs" && parts[3] === "steer") {
          return await steerTask(deps, req, res, parts);
        }
        if (await answerWorkflowRoutes({ deps, req, res, url, parts })) return;
      } catch (err) {
        if (err instanceof CoreHttpError && [400, 403, 404, 409, 422, 429].includes(err.status)) {
          return send(res, err.status, { detail: err.detail });
        }
        if (err instanceof ScheduleNotFoundError) {
          return send(res, 404, { detail: err.message });
        }
        if (err instanceof TypeError) {
          return send(res, 400, { detail: err.message });
        }
        send(res, 500, { detail: String(err) });
      }
    };

    if (url.pathname === "/healthz") {
      void handle();
      return;
    }

    respondInSpan({ req, res, method, t0, caller, route, handle });
  });
}
