/**
 * End-to-end Temporal workflow test for featureChangeApproval:
 * - Multi-stage approval wakes on signal, applies automatically upon final approval, and auto-reverts when expires_at elapses.
 * - Unapproved requests send reminders and expire when ttlMs elapses.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Client } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoreClient, type FeatureRequestRecord, MemoryState, McpBridge, createConclaveModels } from "@conclave/harness";

import * as activities from "../src/activities.ts";
import { configureActivities } from "../src/activities.ts";
import {
  createDataConverter,
  featureWorkflowIdFor,
  signalFeatureDecision,
  startFeatureApproval,
  temporalClient,
} from "../src/index.ts";

const hasTemporal = (() => {
  try {
    execFileSync("temporal", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createNetServer().listen(0, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

describe.runIf(hasTemporal)("featureChangeApproval Temporal workflow", () => {
  let server: ChildProcess;
  let client: Client;
  let worker: Worker;
  let running: Promise<void>;
  let mockCoreServer: ReturnType<typeof createServer>;
  let mockCoreUrl: string;

  const requests = new Map<string, FeatureRequestRecord>();
  const events: string[] = [];

  beforeAll(async () => {
    const corePort = await freePort();
    mockCoreUrl = `http://127.0.0.1:${corePort}`;
    mockCoreServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", mockCoreUrl);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const m = /^\/v1\/feature-requests\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
      if (!m) {
        res.writeHead(404).end(JSON.stringify({ detail: "not found" }));
        return;
      }
      const rid = decodeURIComponent(m[1]!);
      const op = m[2];
      const rec = requests.get(rid);
      if (!rec) {
        res.writeHead(404).end(JSON.stringify({ detail: "unknown feature request" }));
        return;
      }
      if (req.method === "GET" && !op) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rec));
        return;
      }
      if (req.method === "POST" && op === "notify") {
        events.push(`notify:${rid}:${body.reminder ? "reminder" : "initial"}:s${rec.current_stage}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ notified: ["owner"] }));
        return;
      }
      if (req.method === "POST" && op === "apply") {
        rec.status = "applied";
        rec.applied_at = new Date().toISOString();
        events.push(`apply:${rid}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rec));
        return;
      }
      if (req.method === "POST" && op === "revert") {
        rec.reverted_at = new Date().toISOString();
        events.push(`revert:${rid}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rec));
        return;
      }
      if (req.method === "POST" && op === "expire") {
        rec.status = "expired";
        events.push(`expire:${rid}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rec));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ detail: "not found" }));
    });
    await new Promise<void>((r) => mockCoreServer.listen(corePort, "127.0.0.1", r));

    const tPort = await freePort();
    const address = `127.0.0.1:${tPort}`;
    server = spawn(
      "temporal",
      [
        "server",
        "start-dev",
        "--headless",
        "--ip",
        "127.0.0.1",
        "--port",
        String(tPort),
        "--ui-port",
        String(await freePort()),
      ],
      { stdio: "ignore" },
    );
    for (let i = 0; i < 60; i++) {
      try {
        client = await temporalClient(address);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    const coreClient = new CoreClient({ sessionUrl: mockCoreUrl, brokerUrl: mockCoreUrl });
    configureActivities({
      core: coreClient,
      bridge: new McpBridge({}),
      models: createConclaveModels("faux"),
      leases: new MemoryState(),
      parks: new MemoryState(),
      harnessDir: mkdtempSync(join(tmpdir(), "conclave-ff-wf-")),
    });
    const connection = await NativeConnection.connect({ address });
    worker = await Worker.create({
      connection,
      taskQueue: "conclave-agents",
      workflowsPath: fileURLToPath(new URL("../src/workflows.ts", import.meta.url)),
      activities,
      dataConverter: createDataConverter(),
    });
    running = worker.run();
  }, 45_000);

  afterAll(async () => {
    worker?.shutdown();
    await running?.catch(() => undefined);
    server?.kill("SIGTERM");
    mockCoreServer?.close();
  });

  it("advances stages on signal, applies immediately on final approval, and auto-reverts time-boxed rule", async () => {
    const rid = "freq_test_1";
    const expiresAt = new Date(Date.now() + 900).toISOString();
    requests.set(rid, {
      request_id: rid,
      feature_key: "diagrams",
      action: "set_rule",
      desired_state: { scope_kind: "user", scope_id: "ben", effect: "allow" },
      reason: "short pilot",
      requested_by: "ana",
      workflow_id: featureWorkflowIdFor(rid),
      stages: [
        { stage: 1, kind: "owner", status: "pending" },
        { stage: 2, kind: "role", id: "compliance_admin", status: "pending" },
      ],
      current_stage: 0,
      status: "pending",
      expires_at: expiresAt,
    });

    const wfId = await startFeatureApproval(client, { requestId: rid, reminderMs: 30_000, ttlMs: 60_000 });
    const handle = client.workflow.getHandle(wfId);

    // Wait briefly for initial stage 0 notification
    await new Promise((r) => setTimeout(r, 350));
    expect(events).toContain(`notify:${rid}:initial:s0`);

    // Stage 1 approved -> advances to stage 2
    requests.get(rid)!.current_stage = 1;
    await signalFeatureDecision(client, rid, "owner");
    await new Promise((r) => setTimeout(r, 350));
    expect(events).toContain(`notify:${rid}:initial:s1`);

    // Stage 2 approved -> status becomes approved -> workflow applies then reverts at expiresAt
    requests.get(rid)!.status = "approved";
    await signalFeatureDecision(client, rid, "comp");

    const finalState = await handle.result();
    expect(finalState.phase).toBe("reverted");
    expect(events).toContain(`apply:${rid}`);
    expect(events).toContain(`revert:${rid}`);
  }, 30_000);

  it("sends reminder and expires unapproved requests after TTL", async () => {
    const rid = "freq_test_expire";
    requests.set(rid, {
      request_id: rid,
      feature_key: "calculators",
      action: "enable",
      desired_state: {},
      reason: "test expiry",
      requested_by: "ana",
      workflow_id: featureWorkflowIdFor(rid),
      stages: [{ stage: 1, kind: "owner", status: "pending" }],
      current_stage: 0,
      status: "pending",
    });

    const wfId = await startFeatureApproval(client, { requestId: rid, reminderMs: 400, ttlMs: 2000 });
    const finalState = await client.workflow.getHandle(wfId).result();
    expect(finalState.phase).toBe("expired");
    expect(finalState.remindersSent).toBeGreaterThanOrEqual(1);
    expect(events).toContain(`expire:${rid}`);
  }, 30_000);
});
