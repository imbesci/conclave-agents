/**
 * End-to-end Temporal workflow test for calculatorPromotionApproval:
 * - Multi-stage approval advances on signal, notifies each stage, and applies on final approval.
 * - Unapproved promotions send SLA reminders and expire after TTL.
 * - Requester cancellation ends the workflow cleanly.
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
  type CalculatorPromotionRecord,
  CoreClient,
  MemoryState,
  McpBridge,
  createConclaveModels,
} from "@conclave/harness";

import * as activities from "../src/activities.ts";
import { configureActivities } from "../src/activities.ts";
import {
  calculatorPromotionWorkflowIdFor,
  createDataConverter,
  temporalClient,
} from "../src/index.ts";
import { calculatorPromotionApproval, calculatorPromotionDecisionSignal, cancelCalculatorPromotionSignal } from "../src/workflows.ts";

/** Starts it with short times. In the product, `ensureSupervised` starts it with those that core has. */
async function startCalculatorPromotion(client: Client, input: Parameters<typeof calculatorPromotionApproval>[0]): Promise<string> {
  const workflowId = calculatorPromotionWorkflowIdFor(input.requestId);
  await client.workflow.start(calculatorPromotionApproval, { taskQueue: "conclave-agents", workflowId, args: [input] });
  return workflowId;
}
const signalCalculatorPromotionDecision = (client: Client, requestId: string, decidedBy?: string) =>
  client.workflow.getHandle(calculatorPromotionWorkflowIdFor(requestId)).signal(calculatorPromotionDecisionSignal, { decidedBy });
const cancelCalculatorPromotion = (client: Client, requestId: string) =>
  client.workflow.getHandle(calculatorPromotionWorkflowIdFor(requestId)).signal(cancelCalculatorPromotionSignal);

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

describe.runIf(hasTemporal)("calculatorPromotionApproval Temporal workflow", () => {
  let server: ChildProcess;
  let client: Client;
  let worker: Worker;
  let running: Promise<void>;
  let mockCoreServer: ReturnType<typeof createServer>;
  let mockCoreUrl: string;

  const promos = new Map<string, CalculatorPromotionRecord>();
  const events: string[] = [];

  beforeAll(async () => {
    const corePort = await freePort();
    mockCoreUrl = `http://127.0.0.1:${corePort}`;
    mockCoreServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", mockCoreUrl);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const m = /^\/v1\/internal\/calculator-promotions\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
      if (!m) {
        res.writeHead(404).end(JSON.stringify({ detail: "not found" }));
        return;
      }
      const rid = decodeURIComponent(m[1]!);
      const op = m[2];
      const rec = promos.get(rid);
      if (!rec) {
        res.writeHead(404).end(JSON.stringify({ detail: "unknown promotion" }));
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
        rec.applied_calc_id = "clc_pub_1";
        rec.applied_version = 1;
        rec.applied_at = new Date().toISOString();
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
      harnessDir: mkdtempSync(join(tmpdir(), "conclave-cp-wf-")),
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

  it("advances multi-stage promotion on signal and applies on final approval", async () => {
    const rid = "cpr_test_approve";
    promos.set(rid, {
      request_id: rid,
      request_kind: "publish",
      source_calc_id: "clc_src_1",
      source_version: 1,
      target_scope: "global",
      target_slug: "fund-net-irr",
      title: "Fund Net IRR",
      desired_agent_discoverable: true,
      requested_by: "ana",
      stages: [
        { stage: 1, kind: "role", id: "platform_admin", status: "pending" },
        { stage: 2, kind: "permission", id: "approvals.compliance", status: "pending" },
      ],
      current_stage: 0,
      status: "pending",
    });

    const wfId = await startCalculatorPromotion(client, {
      requestId: rid,
      reminderMs: 30_000,
      ttlMs: 60_000,
    });
    const handle = client.workflow.getHandle(wfId);

    await new Promise((r) => setTimeout(r, 350));
    expect(events).toContain(`notify:${rid}:initial:s0`);

    promos.get(rid)!.current_stage = 1;
    await signalCalculatorPromotionDecision(client, rid, "plat");
    await new Promise((r) => setTimeout(r, 350));
    expect(events).toContain(`notify:${rid}:initial:s1`);

    promos.get(rid)!.status = "approved";
    await signalCalculatorPromotionDecision(client, rid, "comp");

    const finalState = await handle.result();
    expect(finalState.phase).toBe("applied");
    expect(events).toContain(`apply:${rid}`);
  }, 30_000);

  it("sends reminder and expires unapproved promotion after TTL", async () => {
    const rid = "cpr_test_expire";
    promos.set(rid, {
      request_id: rid,
      request_kind: "publish",
      source_calc_id: "clc_src_2",
      source_version: 1,
      target_scope: "division",
      target_slug: "credit-cover",
      title: "Credit Cover",
      desired_agent_discoverable: true,
      requested_by: "ana",
      stages: [{ stage: 1, kind: "permission", id: "calculators.approve", status: "pending" }],
      current_stage: 0,
      status: "pending",
    });

    const wfId = await startCalculatorPromotion(client, {
      requestId: rid,
      reminderMs: 400,
      ttlMs: 1800,
    });
    const finalState = await client.workflow.getHandle(wfId).result();
    expect(finalState.phase).toBe("expired");
    expect(finalState.remindersSent).toBeGreaterThanOrEqual(1);
    expect(events).toContain(`expire:${rid}`);
  }, 30_000);

  it("ignores spurious cancel signal while core is still pending, then stops cleanly once core marks cancelled", async () => {
    const rid = "cpr_test_cancel";
    const rec: CalculatorPromotionRecord = {
      request_id: rid,
      request_kind: "publish",
      source_calc_id: "clc_src_3",
      source_version: 1,
      target_scope: "division",
      target_slug: "withdrawn-calc",
      title: "Withdrawn Calc",
      desired_agent_discoverable: false,
      requested_by: "ana",
      stages: [{ stage: 1, kind: "permission", id: "calculators.approve", status: "pending" }],
      current_stage: 0,
      status: "pending",
    };
    promos.set(rid, rec);

    const wfId = await startCalculatorPromotion(client, {
      requestId: rid,
      reminderMs: 30_000,
      ttlMs: 60_000,
    });
    const handle = client.workflow.getHandle(wfId);
    await new Promise((r) => setTimeout(r, 250));
    // Spurious cancel signal while core is still pending must NOT terminate the workflow!
    await cancelCalculatorPromotion(client, rid);
    await new Promise((r) => setTimeout(r, 250));
    const desc = await handle.describe();
    expect(desc.status.name).toBe("RUNNING");

    // Once core actually marks the request cancelled, the cancel signal terminates cleanly.
    rec.status = "cancelled";
    await cancelCalculatorPromotion(client, rid);
    const finalState = await handle.result();
    expect(finalState.phase).toBe("cancelled");
  }, 30_000);
});
