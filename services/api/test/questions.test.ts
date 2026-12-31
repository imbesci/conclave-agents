import type { AddressInfo } from "node:net";

import type { Client } from "@temporalio/client";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { createApi } from "../src/http/server.ts";
import { CoreClient } from "../../../packages/harness/src/core/client/client.ts";
import { MemoryState } from "../../../packages/harness/src/state/in-memory.ts";
import { FakeCore } from "../../../packages/harness/test/fakes/core.ts";

let core: FakeCore;
let base: string;
const signals: { name: string; arg: any }[] = [];
const state = new MemoryState();
const temporal = {
  workflow: {
    start: async () => undefined,
    getHandle: () => ({
      signal: async (s: { name: string }, arg: unknown) => void signals.push({ name: s.name, arg }),
    }),
  },
} as unknown as Client;

let api: ReturnType<typeof createApi>;
beforeAll(async () => {
  core = await new FakeCore().start();
  api = createApi({
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    temporal,
    parks: state,
    steers: state,
    checkCaller: async () => true,
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});
afterAll(() => {
  api.close();
  core.stop();
});
beforeEach(() => {
  signals.length = 0;
  core.questions = [];
  core.questionWakes = [];
  core.failNext.clear();
});

const post = async (path: string, body: object = {}) => {
  const r = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, data: (await r.json()) as any };
};
async function waiting() {
  const task = core.root("lead");
  task.can_ask = true;
  const asked = await new CoreClient({ sessionUrl: core.url }).askQuestion(task.task_id, "7:abc", "wf_7", {
    question: "Which?",
    why: "So.",
  });
  return { task, asked };
}

it("only lets a run ask when its caller says that somebody is there", async () => {
  const start = async (more: object) =>
    core.tasks.get(
      (await post("/v1/runs", { space_id: "room", requested_by: "ana", prompt: "Hi", ...more })).data.task_id,
    )!.can_ask;
  expect(await start({})).toBe(false);
  expect(await start({ can_ask: "yes" })).toBe(false);
  expect(await start({ can_ask: true })).toBe(true);
});

it("takes a message to a waiting run as its answer, and wakes it", async () => {
  const { task, asked } = await waiting();
  const r = await post(`/v1/runs/${task.task_id}/steer`, { author: "ben", text: "EUR", mode: "follow_up" });
  expect(r).toMatchObject({ status: 202, data: { answered_question: true, steer: { applied: true } } });
  expect(core.questions[0]).toMatchObject({
    status: "answered",
    settled: { answer: "EUR", answered_by: "ben" },
  });
  expect(signals).toEqual([
    { name: "questionAnswered", arg: { questionId: asked.question_id, piTaskId: "7" } },
  ]);
  expect(await state.pendingSteers(task.task_id)).toEqual([]);
});

it("passes a message on as before when no question is open, and also when it is too long for an answer", async () => {
  const task = core.root("lead");
  task.can_ask = true;
  await post(`/v1/runs/${task.task_id}/steer`, { author: "ben", text: "Hurry" });
  expect(signals.map((s) => s.name)).toEqual(["steerTask"]);

  signals.length = 0;
  const open = await waiting();
  await post(`/v1/runs/${open.task.task_id}/steer`, { author: "ben", text: "x".repeat(6000) });
  expect(signals.map((s) => s.name).sort()).toEqual(["questionAnswered", "steerTask"]);
  expect(signals.find((s) => s.name === "steerTask")!.arg.text).toHaveLength(6000);
});

it("keeps the message for the run to offer again when core can't say", async () => {
  const { task } = await waiting();
  core.failNext.set("POST question-message", { status: 503, times: 1 });
  const r = await post(`/v1/runs/${task.task_id}/steer`, { author: "ben", text: "EUR" });
  expect(r.status).toBe(202);
  expect(signals.map((s) => s.name)).toEqual(["steerTask"]);
  expect(await state.pendingSteers(task.task_id)).toHaveLength(1);
});

it("blocks restricted steer text before persisting, streaming, or signaling Temporal (P2-H3)", async () => {
  const task = core.root("lead");
  core.steerScreenReject = (_tid, _author, txt) => txt.includes("PROJECT_TITAN");
  try {
    const r = await post(`/v1/runs/${task.task_id}/steer`, {
      author: "ben",
      text: "Check PROJECT_TITAN terms",
    });
    expect(r.status).toBe(403);
    expect(signals).toEqual([]);
    expect(await state.pendingSteers(task.task_id)).toEqual([]);
  } finally {
    core.steerScreenReject = undefined;
  }
});

it("rejects steers to non-steerable background runs with 409 while allowing workflow runs", async () => {
  const bgChecker = core.root("checker");
  bgChecker.purpose = "verify";
  const r1 = await post(`/v1/runs/${bgChecker.task_id}/steer`, { author: "ben", text: "Focus on Q4" });
  expect(r1.status).toBe(409);
  expect(signals).toEqual([]);
  expect(await state.pendingSteers(bgChecker.task_id)).toEqual([]);

  const bgGrid = core.root("lead");
  bgGrid.purpose = "grid.row";
  bgGrid.result_schema = { type: "object" };
  const r2 = await post(`/v1/runs/${bgGrid.task_id}/steer`, { author: "ben", text: "Stop" });
  expect(r2.status).toBe(409);
  expect(signals).toEqual([]);

  const wfTask = core.root("lead");
  wfTask.purpose = "workflow";
  const r3 = await post(`/v1/runs/${wfTask.task_id}/steer`, {
    author: "ben",
    text: "Include sensitivity table",
  });
  expect(r3.status).toBe(202);
  expect(signals.map((s) => s.name)).toEqual(["steerTask"]);
});
