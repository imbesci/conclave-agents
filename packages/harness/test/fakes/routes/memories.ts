import { body, send } from "../http.ts";
import type { FakeCore } from "../core.ts";

import type { CoreRequest } from "../core-request.ts";

export async function routeMemories(core: FakeCore, { req, res, url, parts }: CoreRequest): Promise<boolean> {
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "memories" && parts[4] === "context") {
    if (!core.memoryContextPack) return send(res, 404, { detail: "no autonomous memory pack" });
    core.memoriesAsked.push(parts[2]!);
    return send(res, 200, core.memoryContextPack);
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "memories" && parts[4] === "corrections") {
    return send(res, 200, {
      corrections: core.liveCorrections ?? core.memoryContextPack?.standing_corrections ?? [],
    });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "memories" && parts[4] === "search") {
    const b = await body(req);
    core.memoryToolCalls.push({ task: parts[2]!, op: "search", body: b });
    return send(res, 200, {
      memories: core.memoryContextPack?.recalled ?? [],
    });
  }
  if (req.method === "POST" && parts[1] === "tasks" && parts[3] === "memories" && parts[4] === "remember") {
    const b = await body(req);
    core.memoryToolCalls.push({ task: parts[2]!, op: "remember", body: b });
    return send(res, 200, {
      memory_id: "mem_fake_new",
      scope: b?.scope ?? "session",
      kind: b?.kind ?? "correction",
      authority: "directive",
      status: "active",
      action: "created",
      quote_verified: true,
      distinct_sessions: 1,
      graduation_ready: false,
    });
  }
  if (
    req.method === "POST" &&
    parts[1] === "tasks" &&
    parts[3] === "memories" &&
    parts.length === 6 &&
    (parts[5] === "update" || parts[5] === "request-removal")
  ) {
    const b = await body(req);
    core.memoryToolCalls.push({ task: parts[2]!, op: parts[5]!, memoryId: parts[4], body: b });
    return send(
      res,
      200,
      parts[5] === "request-removal"
        ? {
            removed_directly: false,
            request_id: "mcr_fake_1",
            status: "pending",
            untrusted_source: false,
            message: "queued",
          }
        : { memory_id: parts[4], version: 2, authority: "directive", status: "active" },
    );
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "memories" && parts.length === 4) {
    core.memoriesAsked.push(parts[2]!);
    const lim = Number(url.searchParams.get("limit") || "10") || 10;
    const slice = core.memories.slice(0, lim);
    return send(res, 200, {
      memories: slice,
      total_count: core.memories.length,
      truncated: core.memories.length > slice.length,
    });
  }
  if (req.method === "GET" && parts[1] === "tasks" && parts[3] === "memories" && parts.length === 5) {
    const m = core.memories.find((x) => x.memory_id === parts[4]);
    return m ? send(res, 200, m) : send(res, 404, { detail: "unknown memory" });
  }
  return false;
}
