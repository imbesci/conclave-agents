/** The step timeline as it is read back: the same from memory and from Postgres, also for steps from before it kept times. */
import { randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MemoryState, PgState, type TaskStep } from "../src/index.ts";

const BASE = process.env.CONCLAVE_TEST_PG ?? "postgresql://postgres@localhost:5432";
const [T0, T1, T2] = [0, 1, 2].map((m) => `2026-01-02T03:0${m}:00.000Z`) as [string, string, string];

const step = (stepId: string, over: Partial<TaskStep> = {}): TaskStep => ({
  stepId, rootTaskId: "root", taskId: "one", role: "subagent", tool: "docs.read", label: stepId, replaySafe: true, status: "running", ...over,
});
/** Each step's status and times, by its id. */
const times = (steps: TaskStep[]) => Object.fromEntries(steps.map((s) => [s.stepId, [s.status, s.startedAt, s.endedAt]]));

const OLD = ["running", "waiting", "queued", "done", "failed", "cancelled"];
const OLD_TIMES = {
  running: ["running", T0, undefined],
  waiting: ["waiting", T0, undefined],
  queued: ["queued", undefined, undefined],
  done: ["done", T0, T1],
  failed: ["failed", T0, T1],
  cancelled: ["cancelled", T0, T1],
};

async function keepsTimes(state: MemoryState | PgState) {
  await state.upsertStep(step("a", { status: "queued", title: "First" }));
  expect(times(await state.listSteps("root"))).toEqual({ a: ["queued", undefined, undefined] });
  await state.upsertStep(step("a", { startedAt: T0, title: "Second" }));
  await state.upsertStep(step("a", { status: "done", startedAt: T1, endedAt: T2 }));
  await state.upsertStep(step("a", { status: "done", endedAt: T1 }));
  const [a] = await state.listSteps("root");
  expect(a).toMatchObject({ status: "done", startedAt: T0, endedAt: T2, title: "First", createdAt: expect.any(String) });
  expect(a).not.toHaveProperty("updatedAt");
  await state.upsertStep(step("a", { status: "running" }));
  expect(times(await state.listSteps("root"))).toEqual({ a: ["running", T0, undefined] });
}

/** A message that answered a question is kept for the record, but isn't handed to the run a second time. */
async function keepsApplied(state: MemoryState | PgState) {
  const steer = { rootTaskId: "asked", author: "ana", text: "EUR" };
  await state.addSteer({ ...steer, steerId: "st_answer", applied: true });
  await state.addSteer({ ...steer, steerId: "st_plain" });
  expect((await state.pendingSteers("asked")).map((s) => s.steerId)).toEqual(["st_plain"]);
  expect((await state.listSteers("asked")).map((s) => [s.steerId, s.applied])).toEqual([["st_answer", true], ["st_plain", false]]);
}

describe("steps in memory", () => {
  it("keep when they first began and ended", () => keepsTimes(new MemoryState()));

  it("keep a message that was an answer without handing it on", () => keepsApplied(new MemoryState()));

  it("from before the times were kept have those of when they were first and last heard of", async () => {
    const state = new MemoryState();
    for (const status of OLD) {
      state.steps.set(status, { ...step(status), status: status as TaskStep["status"], createdAt: T0, updatedAt: T1 });
    }
    state.steps.set("bare", step("bare", { status: "done", createdAt: T0 }));
    expect(times(await state.listSteps("root"))).toEqual({ ...OLD_TIMES, bare: ["done", T0, T0] });
  });
});

const reachable = await (async () => {
  const client = new pg.Client({ connectionString: `${BASE}/postgres`, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!reachable)("steps in Postgres", () => {
  const name = `conclave_agents_test_${randomUUID().slice(0, 8)}`;
  let admin: pg.Client;
  let state: PgState;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: `${BASE}/postgres` });
    await admin.connect();
    await admin.query(`create database ${name}`);
    state = new PgState(`${BASE}/${name}`);
    await state.migrate();
  });
  afterAll(async () => {
    await state?.close();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  it("keep when they first began and ended", () => keepsTimes(state));

  it("keep a message that was an answer without handing it on", () => keepsApplied(state));

  it("from before the times were kept have those of when they were first and last heard of", async () => {
    await state.pool.query("delete from task_step");
    for (const status of OLD) {
      await state.pool.query(
        `insert into task_step (step_id, root_task_id, task_id, role, tool, label, status, created_at, updated_at)
         values ($1, 'root', 'one', 'subagent', 'docs.read', $1, $1, $2, $3)`,
        [status, T0, T1],
      );
    }
    const { rows } = await state.pool.query("select 1 from task_step where started_at is null and ended_at is null");
    expect(rows).toHaveLength(OLD.length);
    expect(times(await state.listSteps("root"))).toEqual(OLD_TIMES);
  });
});
