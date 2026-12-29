/**
 * End-to-end Temporal workflow test for memoryChangeApproval:
 * - Notifies approvers, advances on signal, and applies on final approval.
 * - Sends SLA reminders and expires after TTL.
 * - Ignores spurious cancel while pending and ends cleanly once core marks cancelled.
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
import {
  CoreClient,
  createConclaveModels,
  McpBridge,
  type MemoryChangeRequestRecord,
  MemoryState,
} from "@conclave/harness";

import * as activities from "../src/activities.ts";
import { configureActivities } from "../src/activities.ts";
import { createDataConverter, memoryChangeWorkflowIdFor, temporalClient } from "../src/index.ts";
import {
  cancelMemoryChangeSignal,
  memoryChangeApproval,
  memoryChangeDecisionSignal,
} from "../src/workflows.ts";

async function startMemoryChange(
  client: Client,
  input: Parameters<typeof memoryChangeApproval>[0],
): Promise<string> {
  const workflowId = memoryChangeWorkflowIdFor(input.requestId);
  await client.workflow.start(memoryChangeApproval, { taskQueue: "conclave-agents", workflowId, args: [input] });
  return workflowId;
}

const signalDecision = (client: Client, requestId: string, decidedBy?: string) =>
  client.workflow.getHandle(memoryChangeWorkflowIdFor(requestId)).signal(memoryChangeDecisionSignal, { decidedBy });

const signalCancel = (client: Client, requestId: string) =>
  client.workflow.getHandle(memoryChangeWorkflowIdFor(requestId)).signal(cancelMemoryChangeSignal);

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

describe.runIf(hasTemporal)("memoryChangeApproval Temporal workflow", () => {
  let server: ChildProcess;
  let client: Client;
  let worker: Worker;
  let running: Promise<void>;
  let mockCoreServer: ReturnType<typeof createServer>;
  let mockCoreUrl: string;

  const requests = new Map<string, MemoryChangeRequestRecord>();
  const events: string[] = [];

  beforeAll(async () => {
    const corePort = await freePort();
    mockCoreUrl = `http://127.0.0.1:${corePort}`;
    mockCoreServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", mockCoreUrl);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const m = /^\/v1\/internal\/memory-change-requests\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
      if (!m) {
        res.writeHead(404).end(JSON.stringify({ detail: "not found" }));
        return;
      }
      const rid = decodeURIComponent(m[1]!);
      const op = m[2];
      const rec = requests.get(rid);
      if (!rec) {
        res.writeHead(404).end(JSON.stringify({ detail: "unknown memory change request" }));
        return;
      }
      if (req.method === "GET" && !op) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rec));
        return;
      }
      if (req.method === "POST" && op === "notify") {
        events.push(`notify:${rid}:${body.reminder ? "reminder" : "initial"}:s${rec.current_stage}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ notified: ["approver"] }));
        return;
      }
      if (req.method === "POST" && op === "apply") {
        rec.status = "applied";
        rec.applied_memory_id = "mem_pub_1";
        events.push(`apply:${rid}`);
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
      harnessDir: mkdtempSync(join(tmpdir(), "conclave-mc-wf-")),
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

  it("notifies stage, applies on approval signal, and finishes in applied phase", async () => {
    const rid = "mcr_test_approve";
    requests.set(rid, {
      request_id: rid,
      request_kind: "publish_division",
      source_memory_id: "mem_1",
      source_scope: "personal",
      target_scope: "division",
      target_division_id: "credit",
      target_authority: "directive",
      snapshot_sha256: "a".repeat(64),
      requested_by: "ana",
      stages: [{ stage: 1, kind: "permission", id: "memory.manage", status: "pending" }],
      current_stage: 0,
      status: "pending",
    });

    const wfId = await startMemoryChange(client, { requestId: rid, reminderMs: 30_000, ttlMs: 60_000 });
    const handle = client.workflow.getHandle(wfId);

    await new Promise((r) => setTimeout(r, 350));
    expect(events).toContain(`notify:${rid}:initial:s0`);

    requests.get(rid)!.status = "approved";
    await signalDecision(client, rid, "admin");
    const finalState = await handle.result();
    expect(finalState.phase).toBe("applied");
    expect(events).toContain(`apply:${rid}`);
  }, 30_000);

  it("sends reminder and expires unapproved removal/publication after TTL", async () => {
    const rid = "mcr_test_expire";
    requests.set(rid, {
      request_id: rid,
      request_kind: "remove_active",
      source_memory_id: "mem_2",
      source_scope: "personal",
      target_authority: "data",
      snapshot_sha256: "b".repeat(64),
      requested_by: "ana",
      stages: [{ stage: 1, kind: "user", id: "ana", status: "pending" }],
      current_stage: 0,
      status: "pending",
    });

    const wfId = await startMemoryChange(client, { requestId: rid, reminderMs: 400, ttlMs: 1800 });
    const finalState = await client.workflow.getHandle(wfId).result();
    expect(finalState.phase).toBe("expired");
    expect(finalState.remindersSent).toBeGreaterThanOrEqual(1);
    expect(events).toContain(`expire:${rid}`);
  }, 30_000);

  it("ends cleanly when cancelled after core updates status", async () => {
    const rid = "mcr_test_cancel";
    const rec: MemoryChangeRequestRecord = {
      request_id: rid,
      request_kind: "upgrade_room_directive",
      source_memory_id: "mem_3",
      source_scope: "space",
      target_space_id: "room_1",
      target_authority: "directive",
      snapshot_sha256: "c".repeat(64),
      requested_by: "ana",
      stages: [{ stage: 1, kind: "room_peer", id: "room_1", status: "pending" }],
      current_stage: 0,
      status: "pending",
    };
    requests.set(rid, rec);

    const wfId = await startMemoryChange(client, { requestId: rid, reminderMs: 30_000, ttlMs: 60_000 });
    const handle = client.workflow.getHandle(wfId);
    await new Promise((r) => setTimeout(r, 250));
    rec.status = "cancelled";
    await signalCancel(client, rid);
    const finalState = await handle.result();
    expect(finalState.phase).toBe("cancelled");
  }, 30_000);
});
