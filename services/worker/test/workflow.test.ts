/**
 * The workflow against a real Temporal dev server (the `temporal` CLI): a task asks for approval, the workflow sleeps
 * holding no worker, the decision is routed through the agents API, and the result is delivered once.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Client } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CoreClient,
  createConclaveModels,
  McpBridge,
  MemoryState,
} from "@conclave/harness";

import { FakeCore, FakeMcp } from "../../../packages/harness/test/fakes.ts";
import { launchOnce } from "../../api/src/launcher.ts";
import { sweepLost } from "../../api/src/lost-sweep.ts";
import { createApi } from "../../api/src/main.ts";
import { sweepStopped } from "../../api/src/stop-sweep.ts";
import { configureActivities } from "../src/activities.ts";
import * as activities from "../src/activities.ts";
import {
  createDataConverter,
  ensureSupervised,
  jobWorkflowIdFor,
  KmsPayloadCodec,
  listPlaybookSchedules,
  LocalAesPayloadCodec,
  openRuns,
  reconcilePlaybookSchedules,
  scheduleIdFor,
  startTask,
  state,
  syncPlaybookSchedule,
  temporalClient,
  triggerPlaybookSchedule,
  workflowIdFor,
} from "../src/index.ts";
import { scheduledPlaybookTask } from "../src/workflows.ts";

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
    const s = createServer().listen(0, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

describe.runIf(hasTemporal)("agentTask workflow", () => {
  let server: ChildProcess;
  let address: string;
  let client: Client;
  let worker: Worker;
  let running: Promise<void>;
  let core: FakeCore;
  let actions: FakeMcp;
  let approved = false;
  const memory = new MemoryState();
  const models = createConclaveModels("faux");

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
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    core = await new FakeCore().start();
    actions = await new FakeMcp("actions", {
      email_send: {
        schema: {
          to: z.array(z.string()),
          subject: z.string(),
          body: z.string(),
        },
        impl: () =>
          approved
            ? {
                text: JSON.stringify({ status: "queued" }),
                meta: { approval_id: "apr_wf" },
              }
            : {
                text: JSON.stringify({ status: "approval_required" }),
                meta: { status: "approval_required", approval_id: "apr_wf" },
              },
      },
    }).start();
    configureActivities({
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      bridge: new McpBridge({ actions: actions.url }),
      models,
      leases: memory,
      parks: memory,
      steps: memory,
      steers: memory,
      harnessDir: mkdtempSync(join(tmpdir(), "conclave-wf-")),
    });
    worker = await Worker.create({
      connection: await NativeConnection.connect({ address }),
      taskQueue: process.env.CONCLAVE_TASK_QUEUE ?? "conclave-agents",
      workflowsPath: fileURLToPath(
        new URL("../src/workflows.ts", import.meta.url),
      ),
      activities,
      dataConverter: createDataConverter(),
    });
    running = worker.run();
  }, 180_000);

  afterAll(async () => {
    worker?.shutdown();
    await running?.catch(() => undefined);
    core?.stop();
    actions?.stop();
    server?.kill("SIGTERM");
  });

  it("starts a queued background run once and gives its result to core, not to the room", async () => {
    models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("submit_result", { value: 42 })], { stopReason: "toolUse" }),
    ]);
    const task = core.root("researcher");
    task.purpose = "monitor";
    task.result_schema = { type: "object", properties: { value: { type: "number" } }, required: ["value"] };
    const launch = { launch_id: "lnc_1", task_id: task.task_id, prompt: "Read the figure" };
    core.launches.push(launch, launch); // core hands a launch out twice if a start was lost
    const delivered = core.delivered.length;
    const api = new CoreClient({ sessionUrl: core.url, brokerUrl: core.url });
    expect(await launchOnce(api, client)).toBe(2);
    expect(core.launchEvents).toEqual(["lnc_1:started", "lnc_1:started"]);
    for (let i = 0; i < 100 && !core.submitted.length; i++) await new Promise((r) => setTimeout(r, 200));
    expect(core.submitted).toMatchObject([{ task: task.task_id, result: { value: 42 } }]);
    expect(core.delivered.length).toBe(delivered);
  }, 60_000);

  it("sleeps on an approval holding no worker, then finishes once it's decided", async () => {
    models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("actions__email_send", {
            to: ["ben"],
            subject: "s",
            body: "b",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Sent the summary to Ben.")]),
    ]);
    const task = core.root("lead");
    const workflowId = await startTask(
      client,
      task.task_id,
      "Email ben the summary",
    );

    let s = await state(client, task.task_id);
    for (let i = 0; i < 100 && s.phase !== "asleep"; i++) {
      await new Promise((r) => setTimeout(r, 200));
      s = await state(client, task.task_id);
    }
    expect(s).toMatchObject({
      phase: "asleep",
      pendingApprovals: 1,
      activations: 1,
    });

    const api = createApi({
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      temporal: client,
      parks: memory,
      steps: memory,
      steers: memory,
      checkCaller: async () => true,
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
    const early = await fetch(`${base}/v1/approvals/apr_wf/decided`, {
      method: "POST",
    });
    expect(early.status).toBe(409);

    approved = true;
    core.approvals.set("apr_wf", "approved");
    const routed = await fetch(`${base}/v1/approvals/apr_wf/decided`, {
      method: "POST",
    });
    expect(await routed.json()).toEqual({
      routed: true,
      workflow_id: workflowId,
    });

    const result = await client.workflow.getHandle(workflowId).result();
    expect(result).toMatchObject({ phase: "done", activations: 2 });
    expect(core.delivered).toEqual([
      {
        task: task.task_id,
        body: { text: "Sent the summary to Ben.", artifacts: [] },
      },
    ]);

    // Verify steering and immediate cancellation on a sleeping task never delivers.
    approved = false;
    models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("actions__email_send", {
            to: ["ben"],
            subject: "s2",
            body: "b2",
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const task2 = core.root("lead");
    const wf2 = await startTask(client, task2.task_id, "Email ben again");
    let s2 = await state(client, task2.task_id);
    for (let i = 0; i < 100 && s2.phase !== "asleep"; i++) {
      await new Promise((r) => setTimeout(r, 200));
      s2 = await state(client, task2.task_id);
    }
    const steered = await fetch(`${base}/v1/runs/${task2.task_id}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ author: "ana", text: "also include Q3" }),
    });
    expect(steered.status).toBe(202);
    const cancelled = await fetch(`${base}/v1/runs/${task2.task_id}/cancel`, {
      method: "POST",
    });
    expect(cancelled.status).toBe(202);
    const r2 = await client.workflow.getHandle(wf2).result();
    expect(r2.phase).toBe("cancelled");
    expect(core.delivered.filter((d) => d.task === task2.task_id)).toEqual([]);

    // Verify real Temporal server history holds ONLY encrypted payloads (zero plaintext prompt/answer on the server!).
    const rawHistory = await client.workflowService.getWorkflowExecutionHistory(
      {
        namespace: "default",
        execution: { workflowId },
      },
    );
    const rawJson = JSON.stringify(rawHistory);
    expect(rawJson).not.toContain("Email ben the summary");
    expect(rawJson).not.toContain("Sent the summary to Ben.");
    expect(rawJson).toContain(
      Buffer.from("binary/conclave-encrypted-v1").toString("base64"),
    );

    // Verify encrypted Temporal payload codec hides plaintext AND refuses unencrypted payloads (M4).
    const codec = new LocalAesPayloadCodec(Buffer.alloc(32, 7));
    const secret = Buffer.from('{"prompt":"CANARY-FALCON-7731"}');
    const encoded = await codec.encode([
      { metadata: { encoding: Buffer.from("json/plain") }, data: secret },
    ]);
    expect(Buffer.from(encoded[0]!.data!).toString("utf8")).not.toContain(
      "CANARY-FALCON-7731",
    );
    const decoded = await codec.decode(encoded);
    expect(Buffer.from(decoded[0]!.data!).toString("utf8")).toBe(
      '{"prompt":"CANARY-FALCON-7731"}',
    );
    await expect(
      codec.decode([
        { metadata: { encoding: Buffer.from("json/plain") }, data: secret },
      ]),
    ).rejects.toThrow(/refusing unencrypted/);

    api.close();
  }, 120_000);

  it("ends the workflow of a stopped run that doesn't react, and leaves one alone that wasn't stopped", async () => {
    const api = createApi({
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      temporal: client, parks: memory, steps: memory, steers: memory, checkCaller: async () => true,
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
    const coreClient = new CoreClient({ sessionUrl: core.url, brokerUrl: core.url });
    const hang = async () => {
      const id = core.root("lead").task_id;
      const handle = await client.workflow.start("agentTask", {
        taskQueue: "nobody-works-here", workflowId: workflowIdFor(id), args: [{ rootTaskId: id, prompt: "Hang" }],
      });
      return { id, status: async () => (await handle.describe()).status.name, handle };
    };
    const [stuck, untold, going] = [await hang(), await hang(), await hang()];
    const cancelled = await fetch(`${base}/v1/runs/${stuck.id}/cancel`, { method: "POST" });
    expect(await cancelled.json()).toEqual({ cancelling: true, told: true });
    // Stopped in core while this service was away.
    core.tasks.get(untold.id)!.status = "cancelled";
    // Temporal lists a new workflow only after a moment.
    for (let i = 0; i < 50 && (await openRuns(client)).filter((id) => [stuck.id, untold.id, going.id].includes(id)).length < 3; i++)
      await new Promise((r) => setTimeout(r, 200));

    expect(await sweepStopped(coreClient, client), "they get a moment to end by themselves").toEqual([]);
    expect(await stuck.status()).toBe("RUNNING");
    core.stoppedAgo.set(stuck.id, 60).set(untold.id, 60);
    expect((await sweepStopped(coreClient, client)).sort()).toEqual([stuck.id, untold.id].sort());
    expect([await stuck.status(), await untold.status(), await going.status()]).toEqual(["TERMINATED", "TERMINATED", "RUNNING"]);
    await going.handle.terminate();
    const never = await fetch(`${base}/v1/runs/t_never_started/cancel`, { method: "POST" });
    expect(await never.json(), "nothing to tell").toMatchObject({ told: true });
    api.close();
  }, 60_000);

  it("has core end a run whose workflow is gone or over, and leaves the ones at work alone", async () => {
    const coreClient = new CoreClient({ sessionUrl: core.url, brokerUrl: core.url });
    for (const t of core.tasks.values()) if (t.status === "running") t.status = "cancelled";
    const [never, over, going] = [core.root("lead"), core.root("lead"), core.root("lead")].map((t) => t.task_id) as [string, string, string];
    const begin = (id: string) =>
      client.workflow.start("agentTask", {
        taskQueue: "nobody-works-here", workflowId: workflowIdFor(id), args: [{ rootTaskId: id, prompt: "Hang" }],
      });
    await (await begin(over)).terminate();
    const handle = await begin(going);
    expect((await sweepLost(coreClient, client)).sort()).toEqual([never, over].sort());
    expect([never, over, going].map((id) => core.tasks.get(id)!.status)).toEqual(["failed", "failed", "running"]);
    expect(await sweepLost(coreClient, client)).toEqual([]);
    await handle.terminate();
  }, 60_000);

  it("brings schedules in line with core, writing only those that changed", async () => {
    const coreClient = new CoreClient({ sessionUrl: core.url, brokerUrl: core.url });
    const pb = (slug: string, patch: object = {}) => ({
      playbook_id: `pbk_${slug}`, slug, name: slug, version: 1, division_id: null, space_id: "sp_1", role: "lead", prompt: "Go",
      schedule_cron: "0 9 * * 1-5", schedule_timezone: "America/New_York", schedule_enabled: true,
      updated_at: "2026-12-28T10:00:00+00:00", ...patch,
    });
    const put = (p: ReturnType<typeof pb>) => core.playbooks.set(p.playbook_id, p as never);
    const sync = async () => (await reconcilePlaybookSchedules(client, coreClient, { onlyChanged: true })).map((s) => s.schedule_id).sort();
    const listed = async (ids: string[]) => {
      for (let i = 0; i < 50; i++) {
        const now = (await listPlaybookSchedules(client)).filter((s) => !s.paused).map((s) => s.schedule_id).sort();
        if (JSON.stringify(now) === JSON.stringify(ids)) return;
        await new Promise((r) => setTimeout(r, 200));
      }
      expect((await listPlaybookSchedules(client)).filter((s) => !s.paused).map((s) => s.schedule_id).sort()).toEqual(ids);
    };
    core.playbooks.clear();
    const [a, b] = [scheduleIdFor(null, "sync-a"), scheduleIdFor(null, "sync-b")];
    put(pb("sync-a"));
    put(pb("sync-b"));
    expect(await sync()).toEqual([a, b]);
    await listed([a, b]);
    expect(await sync()).toEqual([]);
    // Switched off while Temporal was away.
    put(pb("sync-a", { schedule_enabled: false, updated_at: "2026-12-28T11:00:00+00:00" }));
    expect(await sync()).toEqual([a]);
    await listed([b]);
    core.playbooks.clear();
    expect(await sync()).toEqual([]);
    await listed([]);
  }, 60_000);

  it("sleeps on a question holding no worker, and goes on once its answer is claimed or a message closes it", async () => {
    const question = (n: number) =>
      fauxAssistantMessage([fauxToolCall("questions__ask", { kind: "yes_no", question: `Q${n}?`, why: "It matters." })], {
        stopReason: "toolUse",
      });
    models.faux!.setResponses([question(1), question(2), fauxAssistantMessage([fauxText("Went on twice.")])]);
    const api = createApi({
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      temporal: client,
      parks: memory,
      steps: memory,
      steers: memory,
      checkCaller: async () => true,
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
    const post = (path: string, body: object = {}) =>
      fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const started = await post("/v1/runs", { space_id: "room", requested_by: "ana", prompt: "Write it", can_ask: true });
    const { task_id: id, workflow_id: workflowId } = (await started.json()) as { task_id: string; workflow_id: string };
    const open = async (n: number) => {
      for (let i = 0; i < 100; i++) {
        if (core.questions.length === n && (await state(client, id)).pendingQuestions === 1) return core.questions[n - 1]!;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`question ${n} never waited`);
    };
    core.settle(await open(1), "answered", { answered_by: "Ben", answer: "Yes" });
    const at = Date.now();
    expect((await post("/v1/questions/qst_1/answered")).status).toBe(202);
    await open(2);
    expect(Date.now() - at).toBeLessThan(5_000);

    const written = await post(`/v1/runs/${id}/steer`, { author: "ana", text: "No, and add a chart" });
    expect(await written.json()).toMatchObject({ answered_question: true, steer: { applied: true } });
    expect(await client.workflow.getHandle(workflowId).result()).toMatchObject({ phase: "done", activations: 3 });
    expect(core.questionWakes).toEqual([]);
    expect(core.delivered.at(-1)).toMatchObject({ task: id, body: { text: "Went on twice." } });
    api.close();
  }, 60_000);

  it("waits for a place when the room of a scheduled playbook is full", async () => {
    core.playbooks.set("pbk_busy", {
      playbook_id: "pbk_busy", division_id: "equities", space_id: "div-busy", slug: "busy", name: "Busy", version: 1,
      prompt_template: "Prepare the brief", role: "researcher", schedule_cron: "0 7 * * 1-5",
      schedule_timezone: "America/New_York", schedule_enabled: true,
    });
    core.roomBusyTimes = 2;
    models.faux!.setResponses([fauxAssistantMessage([fauxText("A little late.")])]);
    const done = await client.workflow.execute(scheduledPlaybookTask, {
      taskQueue: "conclave-agents",
      workflowId: "playbook-busy",
      args: [{ playbookId: "pbk_busy", busyPauseMs: 100 }],
    });
    expect(done.phase).toBe("done");
    expect(core.roomBusyTimes).toBe(0);
    expect(core.delivered.at(-1)!.body).toMatchObject({ text: "A little late." });
    core.playbooks.delete("pbk_busy");
  });

  it("keeps a finished answer through an outage of a day", async () => {
    models.faux!.setResponses([fauxAssistantMessage([fauxText("Done.")])]);
    const task = core.root("lead");
    const handle = client.workflow.getHandle(await startTask(client, task.task_id, "Go"));
    await handle.result();
    const { events } = await handle.fetchHistory();
    const saved = events!.map((e) => e.activityTaskScheduledEventAttributes).find((a) => a?.activityType?.name === "finish")!;
    expect(saved.retryPolicy!.maximumAttempts ?? 0).toBe(0); // no limit
    expect(Number(saved.scheduleToCloseTimeout!.seconds)).toBe(24 * 3600);
  });

  it("looks after a job of several runs until core says it is over", async () => {
    const work = { kind: "check", id: "chk_1", rev: "" };
    core.jobs.set("check:chk_1", 2);
    await ensureSupervised(client, work, { moved: true });
    await ensureSupervised(client, work, { moved: true }); // asking twice is harmless
    const handle = client.workflow.getHandle(jobWorkflowIdFor("check", "chk_1"));
    await handle.result();
    expect(core.jobs.get("check:chk_1")).toBe(0);
    // Core still lists it, so it's looked after again.
    core.jobs.set("check:chk_1", 1);
    await ensureSupervised(client, work, { moved: false });
    await handle.result();
    expect(core.jobs.get("check:chk_1")).toBe(0);
  });

  it("syncs a playbook into a real Temporal Schedule and fires scheduledPlaybookTask on trigger", async () => {
    const pb = {
      playbook_id: "pbk_morning_1",
      division_id: "equities",
      space_id: "div-equities",
      slug: "morning-brief",
      name: "Equities Morning Brief",
      version: 1,
      prompt_template: "Prepare morning brief",
      role: "researcher",
      schedule_cron: "0 7 * * 1-5",
      schedule_timezone: "America/New_York",
      schedule_enabled: true,
    };
    core.playbooks.set(pb.playbook_id, pb);

    const st = await syncPlaybookSchedule(client, pb);
    expect(st).toBeTruthy();
    expect(st!.schedule_id).toBe(scheduleIdFor("equities", "morning-brief"));
    expect(st!.paused).toBe(false);
    expect(st!.next_run_at).toBeTruthy();

    const listed = await listPlaybookSchedules(client);
    expect(listed.some((s) => s.schedule_id === st!.schedule_id)).toBe(true);

    models.faux!.setResponses([
      fauxAssistantMessage([fauxText("Scheduled morning brief delivered.")]),
    ]);
    const deliveredBefore = core.delivered.length;
    await triggerPlaybookSchedule(client, st!.schedule_id);

    for (let i = 0; i < 60 && core.delivered.length === deliveredBefore; i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(core.delivered.length).toBeGreaterThan(deliveredBefore);
    const delivered = core.delivered.at(-1)!;
    expect(delivered.body).toEqual({
      text: "Scheduled morning brief delivered.",
      artifacts: [],
    });

    // H1: Scheduled brief runs via child workflow `conclave-task-${task_id}`, so state(client, taskId) succeeds!
    const childState = await state(client, delivered.task);
    expect(childState.phase).toBe("done");

    // C1: KmsPayloadCodec decodes Temporal Schedule action args when execution workflowId has -<timestamp> appended,
    // while still rejecting mismatched unrelated workflow IDs!
    const dek = Buffer.alloc(32, 9);
    const edk = Buffer.from("mock-encrypted-dek");
    const mockKms = {
      send: async (cmd: { input?: { EncryptionContext?: Record<string, string> } }) => {
        if ("KeySpec" in (cmd.input ?? {})) {
          return { Plaintext: dek, CiphertextBlob: edk };
        }
        return { Plaintext: dek };
      },
    } as any;
    const kmsCodec = new KmsPayloadCodec("arn:aws:kms:us-east-1:123:key/test", "us-east-1", mockKms);
    const schedTemplateWf = `${scheduleIdFor("equities", "morning-brief")}-workflow`;
    const enc = await kmsCodec.encode(
      [{ metadata: { encoding: Buffer.from("json/plain") }, data: Buffer.from('{"playbookId":"pbk_morning_1"}') }],
      { type: "workflow", namespace: "default", workflowId: schedTemplateWf },
    );
    const dec = await kmsCodec.decode(enc, {
      type: "workflow",
      namespace: "default",
      workflowId: `${schedTemplateWf}-2026-12-21T12:00:00Z`,
    });
    expect(Buffer.from(dec[0]!.data!).toString("utf8")).toBe('{"playbookId":"pbk_morning_1"}');
    await expect(
      kmsCodec.decode(enc, {
        type: "workflow",
        namespace: "default",
        workflowId: "conclave-task-t_unrelated",
      }),
    ).rejects.toThrow(/workflow encryption context mismatch/);

    // Pausing updates the live Temporal Schedule cleanly.
    const paused = await syncPlaybookSchedule(client, {
      ...pb,
      schedule_enabled: false,
    });
    expect(paused?.paused).toBe(true);
  }, 60_000);

  it("stamps actual agent role on delivery and handles native Temporal cancellation while asleep", async () => {
    // 1. Specialist root role (`analyst`) stamps `agent:analyst` instead of hardcoded `agent:lead`, and sends usage.
    models.faux!.setResponses([
      fauxAssistantMessage([fauxText("Analyst delivered cleanly.")]),
    ]);
    const analystTask = core.root("analyst");
    const wfAnalyst = await startTask(
      client,
      analystTask.task_id,
      "Run quick analyst check",
    );
    const resAnalyst = await client.workflow.getHandle(wfAnalyst).result();
    expect(resAnalyst.phase).toBe("done");
    const meta = core.deliveredMeta.find((d) => d.task === analystTask.task_id);
    expect(meta?.author).toBe("agent:analyst");
    expect(meta?.usage).toBeTruthy();

    // 2. Native Temporal handle.cancel() while asleep on approval marks task cancelled in core (never stuck running).
    approved = false;
    models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("actions__email_send", {
            to: ["ben"],
            subject: "cancel-sleep",
            body: "body",
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const sleepTask = core.root("lead");
    const wfSleep = await startTask(
      client,
      sleepTask.task_id,
      "Sleep then native cancel",
    );
    let stSleep = await state(client, sleepTask.task_id);
    for (let i = 0; i < 100 && stSleep.phase !== "asleep"; i++) {
      await new Promise((r) => setTimeout(r, 200));
      stSleep = await state(client, sleepTask.task_id);
    }
    expect(stSleep.phase).toBe("asleep");

    await client.workflow.getHandle(wfSleep).cancel();
    const resCancel = await client.workflow.getHandle(wfSleep).result();
    expect(resCancel.phase).toBe("cancelled");
    expect(core.tasks.get(sleepTask.task_id)?.status).toBe("cancelled");
  }, 60_000);

  it("runs a solo LLM title workflow in parallel on the first prompt of a new personal session", async () => {
    const api = createApi({
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      temporal: client,
      parks: memory,
      checkCaller: async () => true,
    });
    const apiPort = await freePort();
    await new Promise<void>((r) => api.listen(apiPort, "127.0.0.1", () => r()));
    try {
      core.autoTitleSpaces.add("ps_wf_title");
      core.autoTitleCalls = [];
      core.autoTitleUpdated = true;
      let seenTitleUserPrompt = "";
      const respond = (ctx: { messages: ReadonlyArray<{ role?: string; content?: unknown }> }) => {
        models.faux!.appendResponses([respond]);
        const isTitle = ctx.messages.some(
          (m) =>
            m.role === "system" &&
            typeof m.content === "string" &&
            m.content.includes("short, descriptive titles for chat sessions"),
        );
        if (isTitle) {
          const userMsg = ctx.messages.find((m) => m.role === "user");
          seenTitleUserPrompt = JSON.stringify(userMsg?.content ?? "");
        }
        return fauxAssistantMessage([
          fauxText(isTitle ? "Northwind Covenant Headroom" : "Here is the analysis."),
        ]);
      };
      models.faux!.setResponses([respond]);

      const r1 = await fetch(`http://127.0.0.1:${apiPort}/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space_id: "ps_wf_title",
          requested_by: "ana",
          prompt: "LONG BOILERPLATE SKILL TEMPLATE\n" + "x".repeat(3000),
          title_prompt: "/covenant-check (company=Northwind) — Q4 headroom",
        }),
      });
      expect(r1.status).toBe(201);
      const run1 = (await r1.json()) as { task_id: string; workflow_id: string };

      const waitTitleResult = async () => {
        for (let i = 0; i < 40; i++) {
          try {
            return await client.workflow.getHandle(`conclave-title-${run1.task_id}`).result();
          } catch {
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        return client.workflow.getHandle(`conclave-title-${run1.task_id}`).result();
      };
      const [taskRes, titleRes] = await Promise.all([
        client.workflow.getHandle(run1.workflow_id).result(),
        waitTitleResult(),
      ]);
      expect(taskRes.phase).toBe("done");
      expect(titleRes).toEqual({
        status: "updated",
        title: "Northwind Covenant Headroom",
      });
      expect(seenTitleUserPrompt).toContain("/covenant-check (company=Northwind)");
      expect(seenTitleUserPrompt).not.toContain("LONG BOILERPLATE SKILL TEMPLATE");
      expect(core.autoTitleCalls).toEqual([
        { task: run1.task_id, title: "Northwind Covenant Headroom" },
      ]);

      // Second prompt in the same session does not trigger another title call.
      core.autoTitleCalls = [];
      const r2 = await fetch(`http://127.0.0.1:${apiPort}/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space_id: "ps_wf_title",
          requested_by: "ana",
          prompt: "Now break it down by quarter",
        }),
      });
      expect(r2.status).toBe(201);
      const run2 = (await r2.json()) as { task_id: string; workflow_id: string };
      const taskRes2 = await client.workflow.getHandle(run2.workflow_id).result();
      expect(taskRes2.phase).toBe("done");
      expect(core.autoTitleCalls).toEqual([]);
    } finally {
      api.close();
    }
  }, 60_000);
});
