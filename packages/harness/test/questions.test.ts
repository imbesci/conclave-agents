/** Questions to the people in the room: asked once, waited for without a process, and gone on from however they end. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ASK_PARAMETERS, CoreClient, createConclaveModels, McpBridge, MemoryState, piTaskOf, runHarness, type RunDeps, type RunInput } from "../src/index.ts";
import { FakeCore } from "./fakes.ts";

const QUESTION = {
  kind: "pick_one",
  question: "Which currency should the memo use?",
  why: "The figures come in two.",
  options: [{ label: "USD" }, { label: "EUR" }],
  recommended: ["USD"],
};

let core: FakeCore;
beforeAll(async () => {
  core = await new FakeCore().start();
});
afterAll(() => core.stop());
beforeEach(() => {
  core.questions = [];
  core.questionWakes = [];
  core.questionsAsked = 0;
  core.shutOut.clear();
  core.failNext.clear();
  core.runtimeConfigOverride = {};
});

type D = RunDeps & { state: MemoryState; models: ReturnType<typeof createConclaveModels> };
function deps(like?: D): D {
  const state = like?.state ?? new MemoryState();
  return {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({}),
    models: createConclaveModels("faux"),
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    state,
    harnessDir: like?.harnessDir ?? mkdtempSync(join(tmpdir(), "conclave-ask-")),
  };
}

function asking(role = "lead") {
  const task = core.root(role);
  task.can_ask = true;
  return task;
}

const ask = (question: object = QUESTION, more: ReturnType<typeof fauxToolCall>[] = []) =>
  fauxAssistantMessage([fauxToolCall("questions__ask", question as never), ...more], { stopReason: "toolUse" });
const say = (s: string) => fauxAssistantMessage([fauxText(s)]);

const run = (d: D, id: string, more: Partial<RunInput> = {}) =>
  runHarness({ rootTaskId: id, prompt: "Write the memo", workflowId: `wf-${id}`, ...more }, d);
const answers = () => core.questionWakes.map((q) => ({ questionId: q.question_id, piTaskId: piTaskOf(q.call_id) }));

type Ctx = { messages: { role: string; content?: unknown; toolName?: string; toolsAdded?: { name: string }[] }[] };
const heard = (c: unknown) =>
  JSON.stringify((c as Ctx).messages.filter((m) => m.role === "toolResult" && m.toolName === "questions__ask").at(-1)?.content ?? "");
const offered = (c: unknown) => (c as Ctx).messages.flatMap((m) => m.toolsAdded ?? []).map((t) => t.name);

describe("a question", () => {
  it("waits with no process held, and goes on with the answer", async () => {
    const d = deps();
    const task = asking();
    let got = "";
    d.models.faux!.setResponses([ask(), (c: unknown) => ((got = heard(c)), say("In EUR."))] as never);
    const first = await run(d, task.task_id);
    expect(first).toMatchObject({ kind: "asleep", pendingApprovals: 0, pendingQuestions: 1 });
    // It sleeps until core has surely closed the question, not on a poll.
    expect((first as { wakeAt: number }).wakeAt).toBeGreaterThan(Date.parse(core.questions[0]!.expires_at));
    expect(core.questions[0]).toMatchObject({ workflow_id: `wf-${task.task_id}`, question: QUESTION });

    core.settle(core.questions[0]!, "answered", { answered_by: "Ben", answer: "EUR" });
    expect(await run(d, task.task_id, { answers: answers() })).toMatchObject({ kind: "done", text: "In EUR." });
    expect(got).toContain("EUR");
    expect(got).toContain("Ben");
    expect(core.questions).toHaveLength(1);
  });

  it("keeps what it asks out of the steps, which more people may see than the question", async () => {
    const d = deps();
    const task = asking();
    d.models.faux!.setResponses([ask()]);
    await run(d, task.task_id);
    const steps = await d.state.listSteps(task.task_id);
    expect(steps).toMatchObject([{ tool: "questions.ask", status: "waiting", detail: "Waiting for an answer" }]);
    const shown = core.streamEvents.filter((e) => e.task === task.task_id && e.kind === "activity");
    expect(JSON.stringify([steps, shown])).not.toMatch(/currency|USD|two\./);
  });

  it("survives a new worker, and an answer that comes twice or after a wake that found nothing", async () => {
    const d1 = deps();
    const task = asking();
    d1.models.faux!.setResponses([ask()]);
    await run(d1, task.task_id);
    const d2 = deps(d1);
    expect(await run(d2, task.task_id)).toMatchObject({ kind: "asleep", pendingQuestions: 1 });
    core.settle(core.questions[0]!, "answered", { answered_by: "Ana", answer: "USD" });
    const d3 = deps(d1);
    d3.models.faux!.setResponses([say("In USD.")]);
    expect(await run(d3, task.task_id, { answers: [...answers(), ...answers()] })).toMatchObject({ kind: "done", text: "In USD." });
    expect(core.questions).toHaveLength(1);
    expect(core.questionsAsked).toBe(1);
  });

  it("is asked again under the same name while core is away, and never shown twice", async () => {
    const d = deps();
    const task = asking();
    core.failNext.set("POST questions", { status: 503, times: 1 });
    d.models.faux!.setResponses([ask(), say("Done.")]);
    const first = await run(d, task.task_id);
    expect(first).toMatchObject({ kind: "asleep" });
    const { wakeAt } = first as { wakeAt: number };
    expect(wakeAt - Date.now()).toBeLessThan(10_000);
    await new Promise((r) => setTimeout(r, wakeAt - Date.now() + 50));
    expect(await run(d, task.task_id)).toMatchObject({ kind: "asleep", pendingQuestions: 1 });

    // The answer is there but core can't be read at that moment: the run looks again.
    core.settle(core.questions[0]!, "answered", { answered_by: "Ana", answer: "USD" });
    core.failNext.set("GET outcome", { status: 500, times: 1 });
    const third = await run(d, task.task_id, { answers: answers() });
    expect(third).toMatchObject({ kind: "asleep" });
    await new Promise((r) => setTimeout(r, (third as { wakeAt: number }).wakeAt - Date.now() + 50));
    expect(await run(d, task.task_id)).toMatchObject({ kind: "done", text: "Done." });
    expect(core.questions).toHaveLength(1);
  }, 30_000);

  it("goes on with the recommended answer when nobody answered, and ends the run when there was none", async () => {
    const d = deps();
    const task = asking();
    let got = "";
    d.models.faux!.setResponses([ask(), (c: unknown) => ((got = heard(c)), say("Assumed USD."))] as never);
    await run(d, task.task_id);
    core.settle(core.questions[0]!, "expired", { answer: "USD", note: "Nobody answered within 3 days." });
    expect(await run(d, task.task_id, { answers: answers() })).toMatchObject({ kind: "done", text: "Assumed USD." });
    expect(got).toContain("Nobody answered within 3 days");

    const d2 = deps();
    const other = asking();
    d2.models.faux!.setResponses([ask({ ...QUESTION, recommended: undefined }), say("must not run")]);
    await run(d2, other.task_id);
    const note = "Nobody answered this question within 3 days: “Which currency should the memo use?”";
    core.settle(core.questions.at(-1)!, "expired", { go_on: false, note });
    expect(await run(d2, other.task_id, { answers: answers() })).toMatchObject({ kind: "failed", reason: `n${note.slice(1)}` });
  });

  it("still ends the run without an answer when another call of the same turn lets the model go on", async () => {
    const d = deps();
    const task = asking();
    d.models.faux!.setResponses([
      ask(QUESTION, [fauxToolCall("skills__load", { slug: "ic-memo" })]),
      say("I went on regardless."),
    ]);
    await run(d, task.task_id);
    core.settle(core.questions[0]!, "expired", { go_on: false, note: "Nobody answered this question within 3 days: “?”" });
    expect(await run(d, task.task_id, { answers: answers() })).toMatchObject({ kind: "failed" });
  });

  it("tells the model what to correct, and when it has asked enough", async () => {
    const d = deps();
    const task = asking();
    const got: string[] = [];
    const next = (what: ReturnType<typeof say>) => (c: unknown) => (got.push(heard(c)), what);
    d.models.faux!.setResponses([ask({ ...QUESTION, why: "" }), next(say("Fine."))] as never);
    await run(d, task.task_id);
    expect(got[0]).toContain("why is missing");

    const again = asking();
    const d2 = deps();
    d2.models.faux!.setResponses([1, 2, 3, 4].map((n) => ask({ ...QUESTION, question: `Question ${n}?` })).concat(next(say("Assumed.")) as never));
    let out = await run(d2, again.task_id);
    for (let n = 0; n < 3; n++) {
      expect(out.kind).toBe("asleep");
      core.settle(core.questions.at(-1)!, "answered", { answered_by: "Ana", answer: "USD" });
      out = await run(d2, again.task_id, { answers: answers() });
    }
    expect(out).toMatchObject({ kind: "done", text: "Assumed." });
    expect(got[1]).toContain("You have asked 3 times");
    expect(core.questions).toHaveLength(3);
  });

  it("already open goes on when questions are turned off meanwhile", async () => {
    const d = deps();
    const task = asking();
    d.models.faux!.setResponses([ask(), say("Assumed USD.")]);
    await run(d, task.task_id);
    task.can_ask = false;
    core.runtimeConfigOverride = { disabled_feature_tools: ["questions.*"] };
    core.settle(core.questions[0]!, "withdrawn");
    expect(await run(d, task.task_id, { answers: answers() })).toMatchObject({ kind: "done", text: "Assumed USD." });
  });
});

describe("a message to the run", () => {
  const steer = (d: D, id: string, author: string, text: string, mode?: "steer" | "follow_up") =>
    d.state.addSteer({ steerId: `st_${Math.random()}`, rootTaskId: id, author, text, ...(mode ? { mode } : {}) });

  it("that reaches it while it waits is the answer, once", async () => {
    const d = deps();
    const task = asking();
    const seen: string[] = [];
    d.models.faux!.setResponses([ask(), (c: unknown) => (seen.push(JSON.stringify(c)), say("In GBP."))] as never);
    await run(d, task.task_id);
    const s = await steer(d, task.task_id, "ben", "Use GBP throughout");
    expect(await run(d, task.task_id, { steers: [s] })).toMatchObject({ kind: "asleep" });
    expect((await d.state.listSteers(task.task_id))[0]).toMatchObject({ applied: true });
    expect(await run(d, task.task_id, { answers: answers() })).toMatchObject({ kind: "done", text: "In GBP." });
    expect(seen[0]!.split("Use GBP throughout")).toHaveLength(2);
  });

  it("from someone who may not see the question leaves it open and is delivered after it", async () => {
    const d = deps();
    const task = asking();
    core.shutOut.add("eve");
    let seen = "";
    d.models.faux!.setResponses([ask(), (c: unknown) => ((seen = JSON.stringify(c)), say("Done."))] as never);
    await run(d, task.task_id);
    const s = await steer(d, task.task_id, "eve", "Add a chart");
    expect(await run(d, task.task_id, { steers: [s] })).toMatchObject({ kind: "asleep", pendingQuestions: 1 });
    expect(core.questions[0]!.status).toBe("pending");
    core.settle(core.questions[0]!, "answered", { answered_by: "Ana", answer: "USD" });
    await run(d, task.task_id, { answers: answers() });
    expect(seen).toContain("Add a chart");
  });

  it("that came in while the model was writing its question is read before asking", async () => {
    const d = deps();
    const task = asking();
    let got = "";
    d.models.faux!.setResponses([
      async () => {
        await steer(d, task.task_id, "ana", "Use EUR");
        await new Promise((r) => setTimeout(r, 2_200)); // the run looks for messages every 1.5 s
        return ask();
      },
      (c: unknown) => ((got = JSON.stringify(c)), say("In EUR.")),
    ] as never);
    expect(await run(d, task.task_id)).toMatchObject({ kind: "done", text: "In EUR." });
    expect(core.questions).toHaveLength(0);
    expect(got).toContain("someone has just written to you");
    expect(got).toContain("Use EUR");
  }, 15_000);
});

describe("who can ask", () => {
  async function tools(prepare: (t: ReturnType<typeof asking>) => void, role = "lead") {
    const d = deps();
    const task = asking(role);
    prepare(task);
    let names: string[] = [];
    let all = "";
    d.models.faux!.setResponses([
      (c: unknown) => {
        names = offered(c);
        all = JSON.stringify(c);
        return task.result_schema
          ? fauxAssistantMessage([fauxToolCall("submit_result", { value: 1 })], { stopReason: "toolUse" })
          : say("Hello");
      },
    ] as never);
    await run(d, task.task_id);
    return { asks: names.includes("questions__ask"), all };
  }

  it("is a lead with a person in the conversation, who is told when to", async () => {
    const { asks, all } = await tools(() => {});
    expect(asks).toBe(true);
    expect(all).toContain("Most requests need no question");
    expect(all).not.toContain("Nobody is there to answer");
  });

  it("is not a run core gives no leave, nor one from a core that doesn't know questions", async () => {
    expect((await tools((t) => (t.can_ask = false))).asks).toBe(false);
    const old = await tools((t) => delete t.can_ask);
    expect(old.asks).toBe(false);
    expect(old.all).not.toContain("questions__ask");
  });

  it("is not a background run or a workflow, whatever core says, and these are told to assume", async () => {
    const schema = { type: "object", properties: { value: { type: "number" } }, required: ["value"] };
    const grid = await tools((t) => Object.assign(t, { purpose: "grid", result_schema: schema }));
    const workflow = await tools((t) => Object.assign(t, { purpose: "workflow", workflow_id: "wf_1" }));
    for (const r of [grid, workflow]) {
      expect(r.asks).toBe(false);
      expect(r.all).toContain("Nobody is there to answer questions");
      expect(r.all).toContain("list the assumptions you made");
    }
  });

  it("is not a scheduled playbook, which is told to assume though it otherwise looks like a chat", async () => {
    const r = await tools((t) => Object.assign(t, { can_ask: false, unattended: true }));
    expect(r.asks).toBe(false);
    expect(r.all).toContain("list the assumptions you made");
  });

  it("is not a subagent", async () => {
    const d = deps();
    const task = asking();
    const seen: string[][] = [];
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("delegate", { title: "Look", task: "Look it up" })], { stopReason: "toolUse" }),
      (c: unknown) => (seen.push(offered(c)), say("Found.")),
      say("Done."),
    ] as never);
    expect(await run(d, task.task_id)).toMatchObject({ kind: "done" });
    expect(seen[0]).toBeDefined();
    expect(seen[0]).not.toContain("questions__ask");
  });
});

it("takes a schema every provider accepts: one object, no alternatives", () => {
  const text = JSON.stringify(ASK_PARAMETERS);
  expect(JSON.parse(text)).toMatchObject({ type: "object", required: ["kind", "question", "why"] });
  expect(text).not.toMatch(/anyOf|oneOf|allOf|\$ref|\$defs|"type":\[/);
  expect(text.length).toBeLessThan(6000);
});
