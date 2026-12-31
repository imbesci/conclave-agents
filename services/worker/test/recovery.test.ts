import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { Client } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CoreClient, createConclaveModels, McpBridge, MemoryState, type RunOutcome } from "@conclave/harness";

import { FakeCore } from "../../../packages/harness/test/fakes/core.ts";
import * as activities from "../src/activities.ts";
import * as agentTasks from "../src/activities/agent-tasks.ts";
import * as dependencies from "../src/activities/dependencies.ts";
import { createDataConverter } from "../src/index.ts";
import { startTask, state } from "../src/client/tasks.ts";
import { temporalClient } from "../src/client/connection.ts";

const hasTemporal = (() => {
  try {
    execFileSync("temporal", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const memory = new MemoryState();
const models = createConclaveModels("faux");
let core: FakeCore;

beforeAll(async () => {
  core = await new FakeCore().start();
  dependencies.configureActivities({
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({}),
    models,
    leases: memory,
    parks: memory,
    steps: memory,
    steers: memory,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-worker-recovery-")),
  });
});
afterAll(() => core?.stop());
beforeEach(() => core.failNext.clear());

const deliveredTo = (id: string) =>
  core.delivered.filter((d) => d.task === id).map((d) => (d.body as { text: string }).text);
const statusesOf = (id: string) => core.statuses.filter((s) => s.task === id).map((s) => s.status);

describe("handing the outcome to core", () => {
  const done: RunOutcome = { kind: "done", text: "The answer.", artifacts: [] };

  it("never delivers while it can't tell what the run was for", async () => {
    const task = core.root("researcher");
    task.purpose = "monitor";
    core.failNext.set(`GET ${task.task_id}`, { status: 503, times: 1 });
    await expect(agentTasks.finish(task.task_id, { ...done, result: { value: 1 } })).rejects.toThrow(/503/);
    expect(deliveredTo(task.task_id)).toEqual([]);
    delete task.purpose;
    await expect(agentTasks.finish(task.task_id, done)).rejects.toThrow(/what this run was for/);
    expect(deliveredTo(task.task_id)).toEqual([]);

    task.purpose = "monitor";
    await agentTasks.finish(task.task_id, { ...done, result: { value: 1 } });
    expect(core.submitted.filter((s) => s.task === task.task_id)).toMatchObject([{ result: { value: 1 } }]);
    expect(deliveredTo(task.task_id)).toEqual([]);
  });

  it("does not keep asking when core refuses for good, and does when core is only away", async () => {
    const task = core.root("researcher");
    core.failNext.set("POST deliver", { status: 409, times: 1 });
    await expect(agentTasks.finish(task.task_id, done)).rejects.toMatchObject({ nonRetryable: true });
    core.failNext.set("POST deliver", { status: 502, times: 1 });
    const err = await agentTasks.finish(task.task_id, done).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { nonRetryable?: boolean }).nonRetryable).toBeFalsy();
  });

  it("is tried again when core misses that a run failed or was stopped", async () => {
    for (const outcome of [{ kind: "cancelled" }, { kind: "failed", reason: "it broke" }] as RunOutcome[]) {
      const task = core.root("researcher");
      core.failNext.set("POST status", { status: 503, times: 1 });
      await expect(agentTasks.finish(task.task_id, outcome)).rejects.toThrow(/503/);
      await agentTasks.finish(task.task_id, outcome);
      expect(statusesOf(task.task_id)).toEqual([outcome.kind]);
    }
  });

  it("drops characters the database can't store instead of losing the answer", async () => {
    const task = core.root("researcher");
    await agentTasks.finish(task.task_id, {
      kind: "done",
      text: "Lever\0age \ud83d is 4.1x \u{1F4C8}",
      artifacts: [],
    });
    expect(deliveredTo(task.task_id)).toEqual(["Leverage \ufffd is 4.1x \u{1F4C8}"]);
  });

  it("records accrued usage without delivering when a task was cancelled on its final turn", async () => {
    const task = core.root("researcher");
    task.status = "cancelled";
    const usage = {
      input_tokens: 1200,
      output_tokens: 300,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 1500,
      counted_tokens: 1500,
      cost_usd: 0.012,
      latency_ms: 420,
      models: {},
    };
    await agentTasks.finish(task.task_id, { kind: "done", text: "Late answer", artifacts: [], usage });
    expect(deliveredTo(task.task_id)).toEqual([]);
    expect(task.status).toBe("cancelled");
    expect(core.statuses.filter((s) => s.task === task.task_id)).toEqual([
      { task: task.task_id, status: "cancelled", usage },
    ]);
  });
});

describe.runIf(hasTemporal)("a task whose surroundings change", () => {
  let server: ChildProcess;
  let address: string;
  let client: Client;
  const workers: { w: Worker; run: Promise<void> }[] = [];

  const freePort = () =>
    new Promise<number>((resolve) => {
      const s = createServer().listen(0, () => {
        const port = (s.address() as { port: number }).port;
        s.close(() => resolve(port));
      });
    });

  async function startWorker() {
    const w = await Worker.create({
      connection: await NativeConnection.connect({ address }),
      taskQueue: process.env.CONCLAVE_TASK_QUEUE ?? "conclave-agents",
      workflowsPath: fileURLToPath(new URL("../src/workflows.ts", import.meta.url)),
      activities,
      dataConverter: createDataConverter(),
    });
    const entry = { w, run: w.run() };
    workers.push(entry);
    return entry;
  }

  beforeAll(async () => {
    const port = await freePort();
    address = `127.0.0.1:${port}`;
    server = spawn(
      "temporal",
      [
        "server",
        "start-dev",
        "--headless",
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--ui-port",
        String(await freePort()),
        "--log-level",
        "error",
      ],
      { stdio: "ignore" },
    );
    for (let i = 0; i < 120; i++) {
      try {
        client = await temporalClient(address);
        await client.workflowService.getSystemInfo({});
        break;
      } catch {
        await sleep(500);
      }
    }
  }, 180_000);

  afterAll(async () => {
    for (const { w, run } of workers) {
      try {
        w.shutdown();
      } catch {}
      await run.catch(() => undefined);
    }
    server?.kill("SIGTERM");
  });

  it("is carried on by the next worker when the first one is shut down", async () => {
    let asked = 0;
    const slow = async () => {
      asked++;
      if (asked === 1) await sleep(4_000);
      return fauxAssistantMessage([fauxText("The answer is 42.")]);
    };
    models.faux!.setResponses([slow, slow, slow]);
    const first = await startWorker();
    const task = core.root("researcher");
    const workflowId = await startTask(client, task.task_id, "What is the answer?");
    for (let i = 0; i < 100 && asked === 0; i++) await sleep(100);

    first.w.shutdown();
    await first.run;
    await startWorker();

    const result = await client.workflow.getHandle(workflowId).result();
    expect(result.phase).toBe("done");
    expect(deliveredTo(task.task_id)).toEqual(["The answer is 42."]);
    expect(statusesOf(task.task_id)).toEqual([]);
  }, 120_000);

  it("ends as failed, and says so, when core won't take the answer", async () => {
    models.faux!.setResponses([fauxAssistantMessage([fauxText("An answer core can't store.")])]);
    const task = core.root("researcher");
    core.failNext.set("POST deliver", { status: 422, times: 1 });
    const result = await client.workflow.getHandle(await startTask(client, task.task_id, "Hello?")).result();
    expect(result).toMatchObject({ phase: "failed", outcome: "the answer was ready but could not be saved" });
    expect(deliveredTo(task.task_id)).toEqual([
      "I couldn't finish this: the answer was ready but could not be saved.",
    ]);
    expect(core.tasks.get(task.task_id)?.status).toBe("failed");
  }, 60_000);

  it("is marked as stopped when its workflow is cancelled while the model is working", async () => {
    let asked = 0;
    models.faux!.setResponses([
      async () => {
        asked++;
        await sleep(3_000);
        return fauxAssistantMessage([fauxText("Nobody waits for this.")]);
      },
    ]);
    const task = core.root("researcher");
    const handle = client.workflow.getHandle(await startTask(client, task.task_id, "Hello?"));
    for (let i = 0; i < 100 && asked === 0; i++) await sleep(100);
    expect((await state(client, task.task_id)).phase).toBe("running");
    await handle.cancel();
    expect((await handle.result()).phase).toBe("cancelled");
    expect(statusesOf(task.task_id)).toEqual(["cancelled"]);
    expect(deliveredTo(task.task_id)).toEqual([]);
  }, 60_000);
});
