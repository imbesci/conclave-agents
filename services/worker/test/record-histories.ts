import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import { ApplicationFailure } from "@temporalio/activity";
import { Client, Connection, type WorkflowHandle } from "@temporalio/client";
import { historyToJSON } from "@temporalio/common/lib/proto-utils";
import { NativeConnection, Worker } from "@temporalio/worker";

import * as calculatorPromotion from "../src/workflows/calculator-promotion.ts";
import * as featureApproval from "../src/workflows/feature-approval.ts";
import * as jobs from "../src/workflows/jobs.ts";
import * as agentTask from "../src/workflows/agent-task.ts";
import * as afterTurn from "../src/workflows/after-turn.ts";
import * as signals from "../src/workflows/signals.ts";

const version = process.argv[2];
if (!version || !/^v\d+$/.test(version)) throw new Error("give the recordings a version, such as v2");
const out = fileURLToPath(new URL(`./histories/${version}/`, import.meta.url));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const requests = new Map<string, Record<string, unknown>>();
const request = (id: string) => ({ ...requests.get(id)! });
const change = (id: string, to: Record<string, unknown>) => {
  requests.set(id, { ...requests.get(id)!, ...to });
  return request(id);
};
let playbookCalls = 0;
let looks = 0;
const asked = new Map<string, number>();

const activities = {
  activate: async ({ rootTaskId }: { rootTaskId: string }) => {
    const n = (asked.get(rootTaskId) ?? 0) + 1;
    asked.set(rootTaskId, n);
    if (rootTaskId.includes("broken")) throw ApplicationFailure.nonRetryable("broken");
    if (rootTaskId.includes("sleeps") && n === 1) return { kind: "asleep", pendingApprovals: 1 };
    return { kind: "done", text: "ok" };
  },
  finish: async (rootTaskId: string, outcome: { kind: string }) => {
    if (rootTaskId.includes("refused") && outcome.kind === "done")
      throw ApplicationFailure.nonRetryable("refused");
  },
  tendJob: async () => ({ again_in: ++looks < 3 ? 0.2 : null }),
  titleSession: async () => ({ title: "A title" }),
  triggerPlaybookRun: async ({ playbookId }: { playbookId: string }) => {
    if (playbookId === "paused") return { skipped: true, reason: "playbook schedule is paused" };
    if (playbookId === "busy" && ++playbookCalls === 1)
      return { skipped: true, busy: true, reason: "the room is busy" };
    return { skipped: false, task_id: `tsk_${playbookId}`, prompt: "p" };
  },
  getFeatureRequest: async (id: string) => request(id),
  notifyFeatureStage: async () => ({ notified: ["ana"] }),
  applyFeatureRequest: async (id: string) => change(id, { status: "applied" }),
  expireFeatureRequest: async (id: string) => change(id, { status: "expired" }),
  revertFeatureRequest: async (id: string) => change(id, { reverted_at: soon(0) }),
  getCalculatorPromotion: async (id: string) => request(id),
  notifyCalculatorPromotionStage: async () => ({ notified: ["ana"] }),
  applyCalculatorPromotion: async (id: string) => change(id, { status: "applied" }),
  expireCalculatorPromotion: async (id: string) => change(id, { status: "expired" }),
};

const port = await freePort();
const server = spawn(
  "temporal",
  [
    "server",
    "start-dev",
    "--headless",
    "--port",
    String(port),
    "--ui-port",
    String(await freePort()),
    "--log-level",
    "error",
  ],
  { stdio: "ignore" },
);
try {
  const address = `127.0.0.1:${port}`;
  let client: Client | undefined;
  for (let i = 0; i < 100 && !client; i++) {
    try {
      client = new Client({ connection: await Connection.connect({ address }), identity: "recorder" });
    } catch {
      await wait(200);
    }
  }
  if (!client) throw new Error("the Temporal dev server did not start");
  const worker = await Worker.create({
    connection: await NativeConnection.connect({ address }),
    taskQueue: "record",
    identity: "recorder",
    workflowsPath: fileURLToPath(new URL("../src/workflows.ts", import.meta.url)),
    activities,
  });
  const running = worker.run();
  const start = (type: (...a: any[]) => Promise<any>, id: string, arg: unknown) =>
    client!.workflow.start(type, { taskQueue: "record", workflowId: id, args: [arg] });

  const scenes: Record<string, () => Promise<WorkflowHandle>> = {
    "task-done": async () => {
      const h = await start(agentTask.agentTask, "task-done", { rootTaskId: "done", prompt: "p" });
      await h.result();
      return h;
    },
    "task-failed": async () => {
      const h = await start(agentTask.agentTask, "task-failed", { rootTaskId: "broken", prompt: "p" });
      await h.result();
      return h;
    },
    "task-answer-refused": async () => {
      const h = await start(agentTask.agentTask, "task-answer-refused", {
        rootTaskId: "refused",
        prompt: "p",
      });
      await h.result();
      return h;
    },
    "task-asleep": async () => {
      const h = await start(agentTask.agentTask, "task-asleep", { rootTaskId: "sleeps-1", prompt: "p" });
      await wait(1500);
      return h;
    },
    "task-woken": async () => {
      const h = await start(agentTask.agentTask, "task-woken", { rootTaskId: "sleeps-2", prompt: "p" });
      await wait(1000);
      await h.signal(signals.approvalDecided, { approvalId: "a", piTaskId: "p", status: "approved" });
      await h.result();
      return h;
    },
    "task-cancelled": async () => {
      const h = await start(agentTask.agentTask, "task-cancelled", { rootTaskId: "sleeps-3", prompt: "p" });
      await wait(1000);
      await h.signal(signals.cancelTask);
      await h.result();
      return h;
    },
    "playbook-run": async () => {
      const h = await start(agentTask.scheduledPlaybookTask, "playbook-run", { playbookId: "brief" });
      await h.result();
      return h;
    },
    "playbook-busy": async () => {
      const h = await start(agentTask.scheduledPlaybookTask, "playbook-busy", {
        playbookId: "busy",
        busyPauseMs: 200,
      });
      await h.result();
      return h;
    },
    job: async () => {
      const h = await start(jobs.superviseJob, "job", { kind: "check", id: "c" });
      await h.result();
      return h;
    },
    "playbook-paused": async () => {
      const h = await start(agentTask.scheduledPlaybookTask, "playbook-paused", { playbookId: "paused" });
      await h.result();
      return h;
    },
    "session-title": async () => {
      const h = await start(afterTurn.sessionTitle, "session-title", { rootTaskId: "t", prompt: "p" });
      await h.result();
      return h;
    },
  };
  for (const [name, type, decided] of [
    ["feature", featureApproval.featureChangeApproval, featureApproval.featureDecisionSignal],
    [
      "calculator",
      calculatorPromotion.calculatorPromotionApproval,
      calculatorPromotion.calculatorPromotionDecisionSignal,
    ],
  ] as const) {
    const open = (id: string, more: Record<string, unknown> = {}) =>
      requests.set(id, { request_id: id, status: "pending", current_stage: 0, created_at: soon(0), ...more });
    scenes[`${name}-pending`] = async () => {
      open(`${name}-pending`);
      const h = await start(type, `${name}-pending`, { requestId: `${name}-pending` });
      await wait(1000);
      return h;
    };
    scenes[`${name}-reminded`] = async () => {
      open(`${name}-reminded`);
      const h = await start(type, `${name}-reminded`, { requestId: `${name}-reminded`, reminderMs: 700 });
      await wait(2500);
      return h;
    };
    scenes[`${name}-expired`] = async () => {
      open(`${name}-expired`);
      const h = await start(type, `${name}-expired`, {
        requestId: `${name}-expired`,
        reminderMs: 600,
        ttlMs: 1500,
      });
      await h.result();
      return h;
    };
    scenes[`${name}-approved`] = async () => {
      const id = `${name}-approved`;
      open(id);
      const h = await start(type, id, { requestId: id });
      await wait(700);
      change(id, { current_stage: 1 });
      await h.signal(decided, { decidedBy: "ana" });
      await wait(700);
      change(id, { status: "approved" });
      await h.signal(decided, { decidedBy: "ben" });
      await h.result();
      return h;
    };
  }
  scenes["feature-scheduled"] = async () => {
    requests.set("scheduled", {
      request_id: "scheduled",
      status: "scheduled",
      scheduled_for: soon(3_600_000),
      created_at: soon(0),
    });
    const h = await start(featureApproval.featureChangeApproval, "feature-scheduled", {
      requestId: "scheduled",
    });
    await wait(1000);
    return h;
  };
  scenes["feature-waits-to-revert"] = async () => {
    requests.set("timed", {
      request_id: "timed",
      status: "applied",
      expires_at: soon(3_600_000),
      created_at: soon(0),
    });
    const h = await start(featureApproval.featureChangeApproval, "feature-waits-to-revert", {
      requestId: "timed",
    });
    await wait(1000);
    return h;
  };
  scenes["feature-reverted"] = async () => {
    requests.set("over", {
      request_id: "over",
      status: "scheduled",
      scheduled_for: soon(700),
      expires_at: soon(1500),
      created_at: soon(0),
    });
    const h = await start(featureApproval.featureChangeApproval, "feature-reverted", { requestId: "over" });
    await h.result();
    return h;
  };

  mkdirSync(out, { recursive: true });
  for (const [name, play] of Object.entries(scenes)) {
    const history = await (await play()).fetchHistory();
    const text = historyToJSON(history).replace(/"stackTrace": "(?:[^"\\]|\\.)*"/g, '"stackTrace": ""');
    writeFileSync(`${out}${name}.json`, `${text}\n`);
    console.log("recorded", name, history.events?.length);
  }
  worker.shutdown();
  await running;
} finally {
  server.kill("SIGTERM");
}
process.exit(0);
