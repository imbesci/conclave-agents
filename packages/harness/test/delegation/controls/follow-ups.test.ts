import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { runHarness, RunInterrupted } from "../../../src/index.ts";
import { core, deps, say, use, search, piece, statusOf, play, run, type Turn } from "./setup.ts";

describe("a follow-up for a finished subagent", () => {
  const twice =
    (args: Record<string, unknown> = {}, first: Record<string, unknown> = {}) =>
    (t: Turn) =>
      t.n === 0
        ? use(piece(first))
        : t.n === 1
          ? use([
              "delegate",
              { title: "More", task: "And the rest", continue: statusOf(t.last).subagent, ...args },
            ])
          : say("All in.");

  it("goes on in the same conversation, task, tools and model", async () => {
    const { turns, childTasks, out, d, task } = await run(
      twice(
        { size: "small", deliverables: ["b.csv"] },
        { model: "small", effort: "low", allowed_tools: ["store1.search", "sandbox.*"] },
      ),
      (t) =>
        t.asked.includes("the rest")
          ? say("Finished.")
          : t.n
            ? say("Half.")
            : use(["sandbox__export", { path: "a.csv" }]),
    );
    expect(childTasks).toHaveLength(1);
    expect(core.reopened).toEqual([childTasks[0]!.task_id]);
    expect(childTasks[0]!.status).toBe("done");
    const last = turns.child.at(-1)!;
    expect(last.n).toBe(2);
    expect(last.asked).toContain("And the rest");
    expect(last.offered).toEqual(turns.child[0]!.offered);
    expect(last.model).toBe("small");
    expect(turns.lead[2]!.last).toContain("Finished.");
    expect(statusOf(turns.lead[2]!.last)).toMatchObject({
      subagent: childTasks[0]!.task_id,
      turns_used: 1,
      turn_limit: 12,
      effort: "low",
      model: "small",
      exported: [],
      missing_deliverables: ["b.csv"],
    });
    expect(out).toMatchObject({ kind: "done", artifacts: ["art_1"] });
    const cards = (await d.state.listSteps(task.task_id)).filter((s) => s.tool === "delegate.subagent");
    expect(cards.map((s) => [s.title, s.childTaskId])).toEqual([
      ["Piece", childTasks[0]!.task_id],
      ["More", childTasks[0]!.task_id],
    ]);
  });

  it("can go on again and again, and after the turns ran out", async () => {
    const { turns, childTasks } = await run(
      (t) =>
        t.n === 0
          ? use(piece({ size: "small" }))
          : t.n < 3
            ? use(["delegate", { title: "More", task: `Step ${t.n}`, continue: statusOf(t.last).subagent }])
            : say("All in."),
      (t) => (t.asked.includes("Step") ? say(`${t.asked} done`) : search()),
    );
    expect(childTasks).toHaveLength(1);
    expect(turns.lead[3]!.last).toContain("Step 2 done");
    expect(turns.child.at(-1)!.n).toBe(13);
    expect(statusOf(turns.lead[3]!.last)).toMatchObject({
      outcome: "answered",
      turns_used: 1,
      turn_limit: 25,
    });
  });

  it("can change the model and effort, and says what it left alone", async () => {
    const { turns } = await run(twice({ model: "small", effort: "high", allowed_tools: ["store1.*"] }));
    expect(turns.child[1]).toMatchObject({ model: "small", reasoning: "high" });
    expect(statusOf(turns.lead[2]!.last).notes).toEqual([
      "allowed_tools was ignored: a subagent keeps the tools it started with",
    ]);
    const unknown = await run(twice({ model: "huge" }));
    expect(statusOf(unknown.turns.lead[2]!.last)).toMatchObject({
      model: "big",
      notes: ["model huge is not available, so the subagent kept its own"],
    });
  });

  it("brings the files that were withheld when it failed", async () => {
    const { turns, out } = await run(twice(), (t) =>
      t.asked.includes("the rest")
        ? say("Finished.")
        : t.n
          ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid request" })
          : use(["sandbox__export", { path: "a.csv" }]),
    );
    expect(statusOf(turns.lead[1]!.last)).toMatchObject({ outcome: "failed", exported: [] });
    expect(statusOf(turns.lead[2]!.last)).toMatchObject({
      outcome: "answered",
      exported: [{ artifact_id: "art_1", name: "a.csv" }],
    });
    expect(out).toMatchObject({ artifacts: ["art_1"] });
  });

  it("isn't started for one that doesn't exist, was stopped, or is at work already", async () => {
    const unknown = await run((t) => (t.n ? say("All in.") : use(piece({ continue: "t_999" }))));
    expect(unknown.turns.lead[1]!.last).toContain(
      "continue names no finished subagent of yours: t_999. Nothing was started.",
    );
    expect(unknown.childTasks).toEqual([]);

    const stopped = await run((t) => {
      if (t.n === 1) core.tasks.get(statusOf(t.last).subagent)!.status = "cancelled";
      return twice()(t);
    });
    expect(stopped.turns.lead[2]!.last).toContain("This subagent can't go on");
    expect(stopped.childTasks[0]!.status).toBe("cancelled");

    const both = await run((t) =>
      t.n === 0
        ? use(piece())
        : t.n === 1
          ? use(
              ...["A", "B"].map(
                (task) =>
                  ["delegate", { title: task, task, continue: statusOf(t.last).subagent }] as [
                    string,
                    Record<string, unknown>,
                  ],
              ),
            )
          : say("All in."),
    );
    const results = both.turns.lead[2]!.results.slice(1);
    expect(results.filter((r) => r.includes("already at work"))).toHaveLength(1);
    expect(results.filter((r) => r.includes("<subagent_status>"))).toHaveLength(1);
    expect(both.childTasks[0]!.status).toBe("done");
  });

  it("survives a worker that goes away while it is at it", async () => {
    const stop = new AbortController();
    const d1 = deps();
    play(d1, twice(), (t) => {
      if (t.asked.includes("the rest")) stop.abort();
      return say("Half.");
    });
    const task = core.root("lead");
    const input = { rootTaskId: task.task_id, prompt: "Build it all", workflowId: "wf-follow" };
    await expect(runHarness(input, { ...d1, interrupted: stop.signal })).rejects.toBeInstanceOf(
      RunInterrupted,
    );
    const { leases, parks, steps, steers, harnessDir } = d1;
    const d2 = deps({ leases, parks, steps, steers, harnessDir });
    const turns = play(
      d2,
      () => say("All in."),
      () => say("Finished."),
    );
    expect(await runHarness(input, d2)).toMatchObject({ kind: "done", text: "All in." });
    expect(turns.lead[0]!.last).toMatch(/Finished\.|Half\./);
    expect([...core.tasks.values()].filter((t) => t.parent_task_id === task.task_id)).toHaveLength(1);
  });
});
