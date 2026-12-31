import { MODES } from "@conclave/agent-defs";
import { resolveEffectiveModelsCatalog } from "@conclave/harness";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Deps } from "../http/dependencies.ts";
import { send, json } from "../http/json.ts";
import { refreshWidgets } from "../widgets.ts";

export async function answerOpenRoutes(
  deps: Deps,
  req: IncomingMessage,
  res: ServerResponse<IncomingMessage> & { req: IncomingMessage },
  url: URL,
): Promise<boolean> {
  if (req.method === "GET" && url.pathname === "/v1/models") {
    const rtCfg = await deps.core.runtimeConfig(30000, 0).catch(() => undefined);
    if (!rtCfg) {
      send(res, 503, {
        detail: "Couldn't read which models are enabled. Try again in a moment.",
      });
      return true;
    }
    send(res, 200, resolveEffectiveModelsCatalog(rtCfg));
    return true;
  }
  if (req.method === "GET" && url.pathname === "/v1/modes") {
    send(
      res,
      200,
      Object.entries(MODES).map(([id, m]) => ({ id, ...m })),
    );
    return true;
  }
  if (req.method === "POST" && url.pathname === "/v1/widgets/refresh") {
    const b = await json(req).catch(() => undefined);
    if (typeof b?.viewer !== "string" || !b.viewer) {
      send(res, 400, { detail: "viewer is required" });
      return true;
    }
    if (!deps.bridge) {
      send(res, 503, { detail: "no data source is connected" });
      return true;
    }
    const { viewer, widget_ids, force, preview } = b;
    send(
      res,
      200,
      await refreshWidgets({ core: deps.core, bridge: deps.bridge }, { viewer, widget_ids, force, preview }),
    );
    return true;
  }
  return false;
}
