import { describe, expect, it } from "vitest";
import { type RunInput } from "../../../src/index.ts";
import { turnsFor } from "../../../src/delegation/effort.ts";
import { core, deps, say, use, piece, run, one, type Turn } from "./setup.ts";

describe("the thinking level", () => {
  it("is medium for the lead and its subagents when nobody set one", async () => {
    const { turns, status } = await one({});
    expect(turns.lead[0]!.reasoning).toBe("medium");
    expect(turns.child[0]!.reasoning).toBe("medium");
    expect(status.effort).toBe("medium");
  });

  it("follows the platform's setting per role, and the person's before that", async () => {
    core.runtimeConfigOverride = { lead_thinking_level: "high", subagent_thinking_level: "low" };
    const platform = await one({});
    expect([platform.turns.lead[0]!.reasoning, platform.turns.child[0]!.reasoning]).toEqual(["high", "low"]);
    const person = await one({}, undefined, undefined, { thinkingLevel: "xhigh" });
    expect([person.turns.lead[0]!.reasoning, person.turns.child[0]!.reasoning]).toEqual(["xhigh", "xhigh"]);
    core.runtimeConfigOverride = { lead_thinking_level: "enormous", subagent_thinking_level: 3 };
    const wrong = await one({});
    expect([wrong.turns.lead[0]!.reasoning, wrong.turns.child[0]!.reasoning]).toEqual(["medium", "medium"]);
  });

  it("is what the lead asks for, up to what the person chose", async () => {
    const asked = async (effort: string, thinkingLevel?: string) => {
      const { turns, status } = await one({ effort }, undefined, undefined, {
        thinkingLevel,
      } as Partial<RunInput>);
      expect(status.effort).toBe(turns.child[0]!.reasoning ?? "off");
      return [status.effort, status.notes];
    };
    expect(await asked("high")).toEqual(["high", undefined]);
    expect(await asked("low")).toEqual(["low", undefined]);
    expect(await asked("high", "low")).toEqual(["low", ["effort high was not possible, so low was used"]]);
    expect(await asked("low", "high")).toEqual(["low", undefined]);
    expect(await asked("high", "max")).toEqual(["high", undefined]);
    expect(await asked("medium", "off")).toEqual([
      "off",
      ["effort medium was not possible, so off was used"],
    ]);
  });
});

describe("the size of the work", () => {
  it("sets the turn limit, within the platform's", async () => {
    const limits = async () => {
      const out: unknown[] = [];
      for (const size of [undefined, "small", "medium", "large"])
        out.push((await one(size ? { size } : {})).status.turn_limit);
      return out;
    };
    expect(await limits()).toEqual([25, 12, 25, 40]);
    core.runtimeConfigOverride = { max_subagent_turns: 20 };
    expect(await limits()).toEqual([20, 12, 20, 20]);
  });

  it("falls back to 40 when the platform's limit makes no sense, and gives large work all the platform allows", () => {
    for (const cap of [undefined, 0, -3, Number.NaN]) expect(turnsFor("large", 25, cap)).toBe(40);
    expect(turnsFor("large", 25, 60)).toBe(60);
    expect(turnsFor("large", 25, 30)).toBe(30);
    expect(turnsFor(undefined, 25, 60)).toBe(25);
    expect(turnsFor("small", 25, 7.9)).toBe(7);
  });

  it("lets as many subagents work at once as the platform says", async () => {
    core.runtimeConfigOverride = { max_concurrent_subagents: 1 };
    const { d, task } = await run((t) => (t.n ? say("All in.") : use(piece(), piece({ task: "PIECE two" }))));
    const queued = core.streamEvents.filter((e) => e.tool === "delegate.subagent" && e.status === "queued");
    expect(queued).toHaveLength(1);
    expect((await d.state.listSteps(task.task_id)).map((s) => s.status)).toEqual(["done", "done"]);
    core.streamEvents = [];
    core.runtimeConfigOverride = {};
    await run(
      (t) => (t.n ? say("All in.") : use(piece(), piece({ task: "PIECE two" }))),
      undefined,
      deps({ maxConcurrentSubagents: 1 }),
    );
    expect(core.streamEvents.filter((e) => e.status === "queued")).toHaveLength(1);
  });
});

describe("the model", () => {
  const delegateOf = (t: Turn) => t.tools.find((tool) => tool.name === "delegate")!;

  it("is one of the pool the lead is shown, which is its own and the fast one until core sends another", async () => {
    const own = await one({ model: "small" });
    expect(own.turns.child[0]!.model).toBe("small");
    expect(own.status).toMatchObject({ model: "small" });
    expect(delegateOf(own.turns.lead[0]!).description).toMatch(
      /- big \(.*\): the model you run on\n- small \(.*\): quicker/,
    );

    core.runtimeConfigOverride = {
      enabled_models: [
        { provider: "three", id: "plain", name: "Plain", note: "for lists" },
        { id: "gone", name: "Gone", note: "" },
      ],
    };
    const sent = await one({ model: "plain", effort: "high" });
    expect(sent.turns.child[0]!.model).toBe("plain");
    expect(sent.status).toMatchObject({ model: "plain", effort: "off" });
    const { description } = delegateOf(sent.turns.lead[0]!);
    expect(description).toContain("- plain (Plain): for lists");
    expect(description).not.toContain("gone");
  });

  it("is the lead's own when the one it names isn't enabled, and the status says so", async () => {
    const { turns, status, out } = await one({ model: "huge" });
    expect(out).toMatchObject({ kind: "done" });
    expect(turns.child[0]!.model).toBe("big");
    expect(status).toMatchObject({ model: "big", notes: ["model huge is not available, so yours was used"] });
  });

  it("can still be named by tier, which the lead isn't told", async () => {
    const { turns, status } = await one({ model_tier: "fast" });
    expect(status.model).toBe("small");
    expect(JSON.stringify(delegateOf(turns.lead[0]!))).not.toContain("model_tier");
    expect((await one({ model_tier: "lead" })).status.model).toBe("big");
  });
});
