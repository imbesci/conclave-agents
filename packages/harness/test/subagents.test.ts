import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, ReadAfterWrite, type Tx } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  CoreClient,
  createConclaveModels,
  McpBridge,
  piTaskOf,
  MemoryState,
  runHarness,
  RunInterrupted,
  SubagentSlots,
  subagentLimit,
  type RunDeps,
  type SubagentSlotsDoc,
} from "../src/index.ts";
import { acquireSlot, finishTool, parkSlot, releaseSlot, settleSlots, startTool } from "../src/slots.ts";
import { FakeCore, FakeMcp } from "./fakes.ts";

let core: FakeCore;
let store1: FakeMcp;
/** What a search does before it answers, by its query. */
let onSearch: (query: string) => Promise<void> = async () => {};
/** The same for reading one record, by its id. */
let onGet: (recordId: string) => Promise<void> = async () => {};

beforeAll(async () => {
  core = await new FakeCore().start();
  store1 = await new FakeMcp("store1", {
    search: {
      schema: { query: z.string() },
      impl: async ({ query }) => {
        await onSearch(query);
        return { text: JSON.stringify({ items: [{ id: query }] }), meta: { label_ids: [7] } };
      },
    },
    get: {
      schema: { record_id: z.string() },
      impl: async ({ record_id }) => {
        await onGet(record_id);
        return { text: JSON.stringify({ items: [{ id: record_id }] }) };
      },
    },
  }).start();
});

afterAll(() => {
  for (const s of [core, store1]) s?.stop();
});

beforeEach(() => {
  onSearch = async () => {};
  onGet = async () => {};
  core.toolGates.clear();
  core.streamEvents = [];
});

function deps(over: Partial<RunDeps> = {}): RunDeps & { state: MemoryState } {
  const state = new MemoryState();
  return {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({ store1: store1.url }),
    models: createConclaveModels("faux"),
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    state,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-subagents-")),
    ...over,
  };
}

type Call = { name: string; args: Record<string, unknown> };
type Message = { role: string; content: unknown };

const textOf = (m: Message | undefined) =>
  typeof m?.content === "string"
    ? m.content
    : ((m?.content ?? []) as { type: string; text?: string }[]).map((c) => c.text ?? "").join("");

/**
 * A model that plays every agent by what it was asked: the lead delegates to all `children` at once, and each child makes
 * the calls listed for it, all in one turn, before it answers.
 */
function play(d: RunDeps, children: Record<string, Call[]>) {
  const seen = { running: new Set<string>(), most: 0, order: [] as string[], finished: [] as string[], lead: "" };
  const turn = (ctx: { messages: unknown[] }) => {
    const messages = ctx.messages as Message[];
    const asked = textOf(messages.find((m) => m.role === "user"));
    const results = messages.filter((m) => m.role === "toolResult");
    const name = Object.keys(children).find((c) => asked.includes(`Look into ${c}`));
    if (!name) {
      if (!results.length) {
        return fauxAssistantMessage(
          Object.keys(children).map((c) => fauxToolCall("delegate", { title: `Check ${c}`, task: `Look into ${c}` })),
          { stopReason: "toolUse" },
        );
      }
      seen.lead = results.map(textOf).join("\n");
      return fauxAssistantMessage([fauxText("All in.")]);
    }
    if (!results.length) {
      seen.running.add(name);
      seen.order.push(name);
      seen.most = Math.max(seen.most, seen.running.size);
      return fauxAssistantMessage(
        children[name]!.map((c) => fauxToolCall(c.name, c.args as never)),
        { stopReason: "toolUse" },
      );
    }
    seen.running.delete(name);
    seen.finished.push(name);
    return fauxAssistantMessage([fauxText(`${name} is fine. ${results.map(textOf).join(" ")}`)]);
  };
  d.models.faux!.setResponses(Array.from({ length: 60 }, () => turn as never));
  return seen;
}

const search = (query: string): Call => ({ name: "store1__search", args: { query } });
const get = (record_id: string): Call => ({ name: "store1__get", args: { record_id } });
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function slotsOf(dir: string): Promise<SubagentSlotsDoc | undefined> {
  const storage = await openNodeJsonlStorage(dir, BACKGROUND_CONTEXT, { readOnly: true });
  const reader = await Harness.open(
    storage,
    { models: createConclaveModels("faux").models, registry: createRegistry(), readOnly: true },
    BACKGROUND_CONTEXT,
  );
  try {
    return (await reader.snapshot(SubagentSlots, BACKGROUND_CONTEXT)) as SubagentSlotsDoc | undefined;
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

const NO_ONE = { active: [], parked: [], parkedTools: {}, activeTools: {}, waiting: [] };

describe("subagents of one run", () => {
  it("never has more at work than the limit, queues the rest, and finishes them all", async () => {
    const d = deps({ maxConcurrentSubagents: 2 });
    onSearch = () => pause(80);
    const seen = play(d, { Alder: [search("Alder")], Birch: [search("Birch")], Cedar: [search("Cedar")], Doum: [search("Doum")] });
    const task = core.root("lead");
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "Check all four", workflowId: "wf-cap" }, d);

    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(seen.most).toBe(2);
    expect(seen.finished.sort()).toEqual(["Alder", "Birch", "Cedar", "Doum"]);
    for (const name of ["Alder", "Birch", "Cedar", "Doum"]) expect(seen.lead).toContain(`${name} is fine.`);
    // Core has no task for a subagent before it may start, and every one that started ended.
    const children = [...core.tasks.values()].filter((t) => t.parent_task_id === task.task_id);
    expect(children.map((t) => t.status)).toEqual(["done", "done", "done", "done"]);
    expect(await slotsOf(join(d.harnessDir, task.task_id))).toEqual(NO_ONE);

    const queued = core.streamEvents.filter((e) => e.detail === "Waiting for an available subagent slot");
    expect(queued).toHaveLength(2);
    expect(queued.every((e) => e.task === task.task_id && e.status === "queued" && !e.child_task_id)).toBe(true);
    const delegates = (await d.state.listSteps(task.task_id)).filter((s) => s.tool === "delegate.subagent");
    expect(delegates.map((s) => s.status)).toEqual(["done", "done", "done", "done"]);
    expect(delegates.map((s) => s.detail)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("keeps the limit and the queue when the worker goes away in the middle", async () => {
    const d1 = deps({ maxConcurrentSubagents: 2 });
    const stop = new AbortController();
    const names = { Alder: [search("Alder")], Birch: [search("Birch")], Cedar: [search("Cedar")], Doum: [search("Doum")] };
    let started = 0;
    onSearch = async () => {
      if (++started === 2) setTimeout(() => stop.abort(), 50);
      await pause(400);
    };
    const before = play(d1, names);
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Check all four", workflowId: "wf-crash" };
    await expect(runHarness(input, { ...d1, interrupted: stop.signal })).rejects.toBeInstanceOf(RunInterrupted);
    const left = await slotsOf(join(d1.harnessDir, task.task_id));
    expect(left?.active).toHaveLength(2);
    expect(left?.waiting).toHaveLength(2);

    let atOnce = 0;
    let most = 0;
    onSearch = async () => {
      most = Math.max(most, ++atOnce);
      await pause(60);
      atOnce--;
    };
    const { leases, parks, steps, steers, harnessDir } = d1;
    const d2 = deps({ maxConcurrentSubagents: 2, leases, parks, steps, steers, harnessDir });
    const seen = play(d2, names);
    expect(await runHarness(input, d2)).toMatchObject({ kind: "done", text: "All in." });
    expect(most).toBe(2);
    // The two that had begun carry on where they were; only the two that were in line start.
    expect(before.order).toHaveLength(2);
    expect([...before.order, ...seen.order].sort()).toEqual(Object.keys(names));
    for (const name of Object.keys(names)) expect(seen.lead).toContain(`${name} is fine.`);
    expect([...core.tasks.values()].filter((t) => t.parent_task_id === task.task_id)).toHaveLength(4);
    expect(await slotsOf(join(harnessDir, task.task_id))).toEqual(NO_ONE);
  });

  it("lends the slot of a subagent that waits for an approval to the next one, and takes one again after", async () => {
    const d = deps({ maxConcurrentSubagents: 1 });
    core.toolGates.set("store1.get", { approvalId: "apr_a", status: "approval_required" });
    const seen = play(d, { Alder: [get("a-1")], Birch: [search("Birch")] });
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Check both", workflowId: "wf-park" };

    // One approval to wait for: the lead asleep on Alder doesn't count.
    expect(await runHarness(input, d)).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
    expect(seen.order).toEqual(["Alder", "Birch"]);
    expect(seen.finished).toEqual(["Birch"]);
    const parked = await slotsOf(join(d.harnessDir, task.task_id));
    expect(parked).toMatchObject({ active: [], waiting: [] });
    expect(parked?.parked).toHaveLength(1);
    const waiting = (await d.state.listSteps(task.task_id)).filter((s) => s.status === "waiting");
    expect(waiting.map((s) => [s.tool, s.detail])).toEqual([
      ["delegate.subagent", "Waiting for approval decision"],
      ["store1.get", "Waiting for approval decision"],
    ]);

    core.toolGates.set("store1.get", { approvalId: "apr_a", status: "approved" });
    const { piTaskId } = (await d.state.lookup("apr_a"))!;
    const out = await runHarness({ ...input, decisions: [{ approvalId: "apr_a", piTaskId, status: "approved" }] }, d);
    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(seen.finished).toEqual(["Birch", "Alder"]);
    expect(seen.lead).toContain("a-1");
    expect(await slotsOf(join(d.harnessDir, task.task_id))).toEqual(NO_ONE);
  });

  it.each(["approved", "declined"] as const)("hears an approval %s while another subagent is still at work", async (status) => {
    const d = deps();
    core.toolGates.set("store1.get", { approvalId: "apr_live", status: "approval_required" });
    const seen = play(d, { Alder: [get("a-1")], Birch: [search("Birch")] });
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Check both", workflowId: "wf-live" };
    const got: string[] = [];
    onGet = async (id) => void got.push(id);
    let before: string[] | undefined;
    onSearch = async () => {
      let parked;
      while (!(parked = await d.state.lookup("apr_live"))) await pause(10);
      core.toolGates.set("store1.get", { approvalId: "apr_live", status });
      await d.state.addWake("wf-live", { kind: "approval", key: "apr_live", piTaskId: parked.piTaskId, status });
      for (let n = 0; n < 400 && !seen.finished.includes("Alder"); n++) await pause(10);
      before = [...seen.finished];
    };

    // One activation: nothing had to go to sleep and be woken by Temporal.
    expect(await runHarness(input, d)).toMatchObject({ kind: "done", text: "All in." });
    expect(before, "Alder went on while Birch was still searching").toEqual(["Alder"]);
    expect(got).toEqual(status === "approved" ? ["a-1"] : []);
  });

  it("hears the answer to its question while a subagent is still at work", async () => {
    const d = deps();
    const task = core.root("lead");
    task.can_ask = true;
    let answered = false;
    core.questions = [];
    d.models.faux!.setResponses(
      Array.from({ length: 10 }, () => ((ctx: { messages: unknown[] }) => {
        const messages = ctx.messages as Message[];
        const results = messages.some((m) => m.role === "toolResult");
        if (textOf(messages.find((m) => m.role === "user")).includes("Look into Birch")) {
          return results
            ? fauxAssistantMessage([fauxText("Birch is fine.")])
            : fauxAssistantMessage([fauxToolCall("store1__search", { query: "Birch" })], { stopReason: "toolUse" });
        }
        if (results) return fauxAssistantMessage([fauxText("All in.")]);
        return fauxAssistantMessage(
          [
            fauxToolCall("delegate", { title: "Check Birch", task: "Look into Birch" }),
            fauxToolCall("questions__ask", { kind: "yes_no", question: "In EUR?", why: "Both are there.", recommended: ["yes"] }),
          ],
          { stopReason: "toolUse" },
        );
      }) as never),
    );
    onSearch = async () => {
      const step = async () => (await d.state.listSteps(task.task_id)).find((s) => s.tool === "questions.ask");
      while ((await step())?.status !== "waiting") await pause(10);
      const q = core.questions[0]!;
      core.settle(q, "answered", { answered_by: "Ben", answer: "yes" });
      await d.state.addWake("wf-ask-live", { kind: "question", key: q.question_id, piTaskId: piTaskOf(q.call_id), status: "settled" });
      for (let n = 0; n < 400 && !answered; n++) {
        await pause(10);
        answered = (await step())?.status === "done";
      }
    };
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "Check it", workflowId: "wf-ask-live" }, d);
    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(answered).toBe(true);
  });

  it("shows again what a subagent was asked when it goes on after an approval", async () => {
    const d = deps({ maxConcurrentSubagents: 1 });
    core.toolGates.set("store1.get", { approvalId: "apr_brief", status: "approval_required" });
    play(d, { Alder: [get("a-1")] });
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Check it", workflowId: "wf-brief" };
    const shown = () =>
      core.streamEvents.filter((e) => e.tool === "delegate.subagent").map((e) => [e.status, e.args_preview]);
    expect(await runHarness(input, d)).toMatchObject({ kind: "asleep" });
    expect(shown()).toEqual([
      ["running", "Look into Alder"],
      ["waiting", "Look into Alder"],
    ]);

    // While the run sleeps its live answer is cleared, so these frames are all an open page has to go by.
    core.streamEvents = [];
    core.toolGates.set("store1.get", { approvalId: "apr_brief", status: "approved" });
    const { piTaskId } = (await d.state.lookup("apr_brief"))!;
    await runHarness({ ...input, decisions: [{ approvalId: "apr_brief", piTaskId, status: "approved" }] }, d);
    expect(shown()).toEqual([
      ["running", "Look into Alder"],
      ["done", "Look into Alder"],
    ]);
  });

  it("keeps the slot of a subagent that waits for an approval while another of its calls still runs", async () => {
    const d = deps({ maxConcurrentSubagents: 1 });
    core.toolGates.set("store1.get", { approvalId: "apr_par", status: "approval_required" });
    const seen = play(d, { Alder: [search("Alder"), get("a-1")], Birch: [search("Birch")] });
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Check both", workflowId: "wf-parallel" };
    const during: { order: string[]; slots?: SubagentSlotsDoc }[] = [];
    onSearch = async (query) => {
      if (query !== "Alder") return;
      const waits = async () =>
        (await d.state.listSteps(task.task_id)).some((s) => s.tool === "store1.get" && s.status === "waiting");
      while (!(await waits())) await pause(10);
      await pause(400); // time enough for Birch to start, if it could
      during.push({ order: [...seen.order], slots: await slotsOf(join(d.harnessDir, task.task_id)) });
    };

    expect(await runHarness(input, d)).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
    expect(during).toHaveLength(1);
    expect(during[0]!.order).toEqual(["Alder"]);
    expect(during[0]!.slots).toMatchObject({ parked: [], waiting: [{}] });
    expect(during[0]!.slots!.active).toHaveLength(1);
    // As soon as the search is in, Alder only waits, so Birch goes ahead and finishes.
    expect([seen.order, seen.finished]).toEqual([["Alder", "Birch"], ["Birch"]]);
    expect(await slotsOf(join(d.harnessDir, task.task_id))).toMatchObject({ active: [], activeTools: {}, waiting: [] });
    const delegate = (await d.state.listSteps(task.task_id)).filter((s) => s.tool === "delegate.subagent");
    expect(delegate.map((s) => [s.argsPreview, s.status, s.detail]).sort()).toEqual([
      ["Look into Alder", "waiting", "Waiting for approval decision"],
      ["Look into Birch", "done", undefined],
    ]);

    core.toolGates.set("store1.get", { approvalId: "apr_par", status: "approved" });
    const { piTaskId } = (await d.state.lookup("apr_par"))!;
    const out = await runHarness({ ...input, decisions: [{ approvalId: "apr_par", piTaskId, status: "approved" }] }, d);
    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(during, "the finished search isn't run again").toHaveLength(1);
    expect(await slotsOf(join(d.harnessDir, task.task_id))).toEqual(NO_ONE);
  });

  it("keeps the decision of an approved call that was in line for a slot when the worker went away", async () => {
    const d1 = deps({ maxConcurrentSubagents: 1 });
    const children = { Alder: [get("a-1")], Birch: [get("b-1")] };
    core.toolGates.set("store1.get", { approvalId: "apr_crash", status: "approval_required" });
    play(d1, children);
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Check both", workflowId: "wf-queued-crash" };
    expect(await runHarness(input, d1)).toMatchObject({ kind: "asleep", pendingApprovals: 2 });

    // Both are approved. One takes the only slot, and the worker goes away while it runs and the other is in line.
    core.toolGates.set("store1.get", { approvalId: "apr_crash", status: "approved" });
    const stop = new AbortController();
    const ran: string[] = [];
    onGet = async (id) => {
      ran.push(id);
      setTimeout(() => stop.abort(), 150);
      await pause(500);
    };
    const decisions = (await d1.state.lookupAll("apr_crash")).map(({ piTaskId }) => ({
      approvalId: "apr_crash",
      piTaskId,
      status: "approved",
    }));
    await expect(runHarness({ ...input, decisions }, { ...d1, interrupted: stop.signal })).rejects.toBeInstanceOf(RunInterrupted);
    const left = await slotsOf(join(d1.harnessDir, task.task_id));
    expect(left?.active).toHaveLength(1);
    expect(left?.waiting.map((w) => w.signalKey)).toEqual(["resume:apr_crash:1"]);
    expect(ran).toHaveLength(1);

    onGet = async (id) => void ran.push(id);
    const { leases, parks, steps, steers, harnessDir } = d1;
    const d2 = deps({ maxConcurrentSubagents: 1, leases, parks, steps, steers, harnessDir });
    const seen = play(d2, children);
    // Nobody says the decisions again: they are in the stored history.
    expect(await runHarness(input, d2)).toMatchObject({ kind: "done", text: "All in." });
    expect(seen.order, "neither subagent starts over").toEqual([]);
    expect(seen.finished.sort()).toEqual(["Alder", "Birch"]);
    for (const id of ["a-1", "b-1"]) expect(seen.lead).toContain(id);
    const inLine = ran[0] === "a-1" ? "b-1" : "a-1";
    expect(ran.filter((id) => id === inLine)).toHaveLength(1);
    expect([...core.tasks.values()].filter((t) => t.parent_task_id === task.task_id)).toHaveLength(2);
    expect(await slotsOf(join(harnessDir, task.task_id))).toEqual(NO_ONE);
  });

  it("queues an approved subagent while the slots are taken, without losing the decision", async () => {
    const d = deps({ maxConcurrentSubagents: 1 });
    const children = { Alder: [search("Alder"), get("a-1")], Birch: [search("Birch"), get("b-1")] };
    core.toolGates.set("store1.get", { approvalId: "apr_both", status: "approval_required" });
    const seen = play(d, children);
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Check both", workflowId: "wf-full" };
    expect(await runHarness(input, d)).toMatchObject({ kind: "asleep", pendingApprovals: 2 });
    expect((await slotsOf(join(d.harnessDir, task.task_id)))?.parked).toHaveLength(2);

    // Both are decided at once, one each way. One takes the only slot; the other has to wait, then hears its own answer.
    core.toolGates.set("store1.get", { approvalId: "apr_both", status: "approved" });
    core.streamEvents = [];
    const [first, second] = await d.state.lookupAll("apr_both");
    const out = await runHarness(
      {
        ...input,
        decisions: [
          { approvalId: "apr_both", piTaskId: first!.piTaskId, status: "approved" },
          { approvalId: "apr_both", piTaskId: second!.piTaskId, status: "declined" },
        ],
      },
      d,
    );
    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(seen.finished).toHaveLength(2);
    expect(seen.lead).toContain("This action was declined.");
    expect(seen.lead).toMatch(/"id":"[ab]-1"/);
    expect(
      core.streamEvents
        .filter((e) => e.detail === "Waiting for an available subagent slot")
        .map((e) => [e.task, e.status, Boolean(e.child_task_id), String(e.args_preview).slice(0, 9)]),
    ).toEqual([[task.task_id, "queued", true, "Look into"]]);
    expect(await slotsOf(join(d.harnessDir, task.task_id))).toEqual(NO_ONE);
  });

  it("goes on after one of two approvals, and gives the slot back until the second", async () => {
    const d = deps({ maxConcurrentSubagents: 1 });
    core.toolGates.set("store1.get", { approvalId: "apr_two", status: "approval_required" });
    const seen = play(d, { Alder: [get("a-1"), get("a-2")], Birch: [search("Birch")] });
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Check both", workflowId: "wf-two" };
    expect(await runHarness(input, d)).toMatchObject({ kind: "asleep", pendingApprovals: 2 });

    core.toolGates.set("store1.get", { approvalId: "apr_two", status: "approved" });
    const [first, second] = await d.state.lookupAll("apr_two");
    const decide = (piTaskId: string) => ({ ...input, decisions: [{ approvalId: "apr_two", piTaskId, status: "approved" }] });
    expect(await runHarness(decide(first!.piTaskId), d)).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
    expect(await slotsOf(join(d.harnessDir, task.task_id))).toMatchObject({ active: [], activeTools: {}, waiting: [] });
    expect(seen.finished).toEqual(["Birch"]);
    expect(await runHarness(decide(second!.piTaskId), d)).toMatchObject({ kind: "done", text: "All in." });
    expect(await slotsOf(join(d.harnessDir, task.task_id))).toEqual(NO_ONE);
  });

  it("frees every slot when the run is stopped, and when a subagent can't be started", async () => {
    const d = deps({ maxConcurrentSubagents: 1 });
    const stop = new AbortController();
    onSearch = async () => {
      setTimeout(() => stop.abort(), 30);
      await pause(300);
    };
    play(d, { Alder: [search("Alder")], Birch: [search("Birch")] });
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Check both", workflowId: "wf-stop" };
    expect(await runHarness(input, { ...d, signal: stop.signal })).toMatchObject({ kind: "cancelled" });
    expect(await slotsOf(join(d.harnessDir, task.task_id))).toEqual(NO_ONE);
    const stopped = (await d.state.listSteps(task.task_id)).filter((s) => s.tool.startsWith("delegate."));
    expect(stopped.map((s) => [s.status, s.error])).toEqual([
      ["failed", "Stopped before it finished."],
      ["failed", "Stopped before it finished."],
    ]);

    const d2 = deps({ maxConcurrentSubagents: 1 });
    onSearch = async () => {};
    const seen = play(d2, { Alder: [search("Alder")], Birch: [search("Birch")] });
    core.failNext.set("POST tasks", { status: 500, times: 1 });
    const task2 = core.root("lead");
    const out = await runHarness({ rootTaskId: task2.task_id, prompt: "Check both", workflowId: "wf-refused" }, d2);
    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(seen.finished).toHaveLength(1);
    const steps = (await d2.state.listSteps(task2.task_id)).filter((s) => s.tool.startsWith("delegate."));
    expect(steps.map((s) => s.status).sort()).toEqual(["done", "failed"]);
    expect(await slotsOf(join(d2.harnessDir, task2.task_id))).toEqual(NO_ONE);
  });

  it("frees the slot of a subagent that core leaves no tools, for the next in line", async () => {
    const d = deps({ maxConcurrentSubagents: 1 });
    const seen = play(d, { Alder: [search("Alder")], Birch: [search("Birch")] });
    const create = d.core.createChildTask.bind(d.core);
    let emptied: string | undefined;
    d.core.createChildTask = async (...args) => {
      const child = await create(...args);
      if (emptied) return child;
      emptied = child.task_id;
      return { ...child, scope: [] };
    };
    const task = core.root("lead");
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "Check both", workflowId: "wf-empty" }, d);
    expect(out).toMatchObject({ kind: "done", text: "All in." });
    expect(seen.finished).toHaveLength(1);
    expect(seen.lead).toContain("None of your tools may be used by a subagent.");
    expect(core.tasks.get(emptied!)!.status).toBe("failed");
    const steps = (await d.state.listSteps(task.task_id)).filter((s) => s.tool.startsWith("delegate."));
    expect(steps.map((s) => s.status).sort()).toEqual(["done", "failed"]);
    expect(await slotsOf(join(d.harnessDir, task.task_id))).toEqual(NO_ONE);
  });

  it("reports a subagent's steps on its own task, links them to the lead's step, and streams no tokens for it", async () => {
    const d = deps();
    play(d, { Alder: [search("Alder")] });
    const task = core.root("lead");
    await runHarness({ rootTaskId: task.task_id, prompt: "Check it", workflowId: "wf-steps" }, d);
    const child = [...core.tasks.values()].find((t) => t.parent_task_id === task.task_id)!;

    const ofChild = core.streamEvents.filter((e) => e.task === child.task_id);
    expect(ofChild.map((e) => [e.kind, e.tool, e.status])).toEqual([
      ["activity", "store1.search", "running"],
      ["activity", "store1.search", "done"],
    ]);
    const delegate = core.streamEvents.filter((e) => e.tool === "delegate.subagent");
    expect(delegate.map((e) => [e.task, e.status, e.child_task_id])).toEqual([
      [task.task_id, "running", child.task_id],
      [task.task_id, "done", child.task_id],
    ]);
    // The lead's own words are the only ones streamed.
    const words = core.streamEvents.filter((e) => ["token", "thinking", "writing"].includes(e.kind));
    expect(words.every((e) => e.task === task.task_id && e.role === "lead")).toBe(true);
    expect(words.some((e) => String(e.text ?? "").includes("Alder is fine"))).toBe(false);

    const steps = await d.state.listSteps(task.task_id);
    expect(steps.find((s) => s.tool === "delegate.subagent")).toMatchObject({
      taskId: task.task_id,
      childTaskId: child.task_id,
    });
    expect(steps.find((s) => s.tool === "store1.search")).toMatchObject({ taskId: child.task_id, rootTaskId: task.task_id });
  });

  it("takes its limit from the caller, then the environment, then 3, and never goes below 1", () => {
    const before = process.env.CONCLAVE_MAX_CONCURRENT_SUBAGENTS;
    try {
      delete process.env.CONCLAVE_MAX_CONCURRENT_SUBAGENTS;
      expect([subagentLimit(), subagentLimit(5), subagentLimit(0)]).toEqual([3, 5, 1]);
      process.env.CONCLAVE_MAX_CONCURRENT_SUBAGENTS = "7";
      expect([subagentLimit(), subagentLimit(2)]).toEqual([7, 2]);
      process.env.CONCLAVE_MAX_CONCURRENT_SUBAGENTS = "many";
      expect(subagentLimit()).toBe(3);
      for (const blank of ["", "   "]) {
        process.env.CONCLAVE_MAX_CONCURRENT_SUBAGENTS = blank;
        expect(subagentLimit()).toBe(3);
      }
    } finally {
      if (before === undefined) delete process.env.CONCLAVE_MAX_CONCURRENT_SUBAGENTS;
      else process.env.CONCLAVE_MAX_CONCURRENT_SUBAGENTS = before;
    }
  });
});

/** The slots document, tasks and signals of a Session, with Pi Durable's rule that nothing is read after a table write. */
function session() {
  const doc: SubagentSlotsDoc = { active: [], parked: [], parkedTools: {}, activeTools: {}, waiting: [] };
  const ended = new Set<string>();
  const woken: string[] = [];
  const commit = async <T>(change: (tx: Tx) => Promise<T>): Promise<T> => {
    let wrote = false;
    const read = (what: string) => {
      if (wrote) throw new ReadAfterWrite(what);
    };
    return change({
      doc: async () => doc,
      task: async (id: number) => {
        read("Tx.task()");
        return { state: { status: ended.has(String(id)) ? "terminal" : "sleeping" }, abortRequested: false };
      },
      signal: async (id: number, _token: unknown, key: string) => {
        read("Tx.signal()");
        await Promise.resolve();
        wrote = true;
        woken.push(`${id}:${key}`);
        return "delivered";
      },
    } as unknown as Tx);
  };
  const start = (id: string, max: number) =>
    commit((tx) => acquireSlot(tx, max, { taskId: id, signalKey: `slot:${id}`, delegateId: id }));
  const resume = (delegateId: string, tool: string, max: number) =>
    commit((tx) => startTool(tx, max, delegateId, tool, `resume:${tool}`));
  return { doc, ended, woken, commit, start, resume };
}

describe("subagent slots", () => {
  it("wakes several in one commit, in the order they came", async () => {
    const s = session();
    expect(await s.start("1", 1)).toBeUndefined();
    expect(await s.start("2", 1)).toBe("slot:2");
    expect(await s.start("3", 1)).toBe("slot:3");
    expect(await s.start("4", 1)).toBe("slot:4");
    // Asked again after a crash, a call keeps its place.
    expect(await s.start("2", 1)).toBe("slot:2");
    await s.commit((tx) => releaseSlot(tx, 2, "1"));
    expect(s.woken).toEqual(["2:slot:2", "3:slot:3"]);
    expect(s.doc).toMatchObject({ active: ["2", "3"], waiting: [{ taskId: "4" }] });
  });

  it("frees the slot of a call that ended without a word, and skips those no longer in line", async () => {
    const s = session();
    await s.start("1", 1);
    await s.start("2", 1);
    await s.start("3", 1);
    s.ended.add("1").add("2");
    expect(await s.commit((tx) => settleSlots(tx, 1))).toBe(1);
    expect(s.woken).toEqual(["3:slot:3"]);
    expect(s.doc).toEqual({ ...NO_ONE, active: ["3"] });
  });

  it("wakes every approved call of a subagent that has a slot, though none is free", async () => {
    const s = session();
    await s.start("1", 1);
    for (const tool of ["11", "12"]) await s.commit((tx) => parkSlot(tx, 1, "1", tool));
    await s.start("2", 1);
    // 1 waits behind 3, with two calls in line. Its second would otherwise wait for a slot only it could free.
    await s.start("3", 1);
    expect(await s.resume("1", "11", 1)).toBe("resume:11");
    expect(await s.resume("1", "12", 1)).toBe("resume:12");
    await s.commit((tx) => releaseSlot(tx, 1, "2"));
    expect(s.doc.active).toEqual(["3"]);
    await s.commit((tx) => releaseSlot(tx, 1, "3"));
    expect(s.woken).toEqual(["3:slot:3", "11:resume:11", "12:resume:12"]);
    expect(s.doc).toEqual({ ...NO_ONE, active: ["1"], activeTools: { "1": ["11", "12"] } });
  });

  it("keeps the slot while an approved call runs, and gives it back if another still waits", async () => {
    const s = session();
    await s.start("1", 1);
    for (const tool of ["11", "12"]) await s.commit((tx) => parkSlot(tx, 1, "1", tool));
    expect(await s.resume("1", "11", 1)).toBeUndefined();
    await s.start("2", 1);
    expect(s.doc).toMatchObject({ active: ["1"], waiting: [{ taskId: "2" }] });
    expect(await s.commit((tx) => finishTool(tx, 1, "1", "11"))).toBe(true);
    expect(s.doc).toMatchObject({ active: ["2"], parked: ["1"], parkedTools: { "1": ["12"] } });
  });

  it("keeps the slot while a call runs for the first time next to one that waits", async () => {
    const s = session();
    await s.start("1", 1);
    await s.start("2", 1);
    for (const tool of ["11", "12"]) expect(await s.commit((tx) => startTool(tx, 1, "1", tool))).toBeUndefined();
    expect(await s.commit((tx) => parkSlot(tx, 1, "1", "11"))).toBe(false);
    expect(s.doc).toMatchObject({ active: ["1"], parked: [], activeTools: { "1": ["12"] }, waiting: [{ taskId: "2" }] });
    expect(await s.commit((tx) => finishTool(tx, 1, "1", "12"))).toBe(true);
    expect(s.woken).toEqual(["2:slot:2"]);
    expect(s.doc).toMatchObject({ active: ["2"], parked: ["1"], activeTools: {}, waiting: [] });
  });

  it("makes a call wait that starts only after its subagent gave the slot up", async () => {
    const s = session();
    await s.start("1", 1);
    await s.start("2", 1);
    await s.commit((tx) => parkSlot(tx, 1, "1", "11"));
    expect(s.doc.active).toEqual(["2"]);
    expect(await s.commit((tx) => startTool(tx, 1, "1", "12"))).toBe("start:12");
    expect(s.doc.active).toEqual(["2"]);
    await s.commit((tx) => releaseSlot(tx, 1, "2"));
    expect(s.woken).toEqual(["2:slot:2", "12:start:12"]);
    expect(s.doc).toMatchObject({ active: ["1"], activeTools: { "1": ["12"] }, parkedTools: { "1": ["11"] } });
  });

  it("frees the slot when the last running call of a waiting subagent is lost in a crash", async () => {
    const s = session();
    await s.start("1", 1);
    await s.start("2", 1);
    await s.commit((tx) => startTool(tx, 1, "1", "12"));
    await s.commit((tx) => parkSlot(tx, 1, "1", "11"));
    s.ended.add("12");
    expect(await s.commit((tx) => settleSlots(tx, 1))).toBe(1);
    expect(s.doc).toMatchObject({ active: ["2"], parked: ["1"], activeTools: {} });
  });

  it("reads slots stored before every running call was counted", () => {
    const stored = { active: ["1"], parked: ["2"], parkedTools: { "2": ["21"] }, resumedTools: { "1": ["11"] }, waiting: [] };
    const { resumedTools: activeTools, ...same } = stored;
    expect(SubagentSlots.definition.migrate!(stored, 1)).toEqual({ ...same, activeTools });
    expect(SubagentSlots.definition.migrate!({ active: ["1"] }, 1)).toEqual({ ...NO_ONE, active: ["1"] });
  });

  it("counts a subagent again whose waiting call was cut off by a crash", async () => {
    const s = session();
    await s.start("1", 1);
    await s.commit((tx) => parkSlot(tx, 1, "1", "11"));
    s.ended.add("11");
    expect(await s.start("2", 1)).toBe("slot:2");
    expect(s.doc.active).toEqual(["1"]);
  });
});
