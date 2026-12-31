import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";

import { CASES } from "../../eval/cases.ts";
import { evaluate, passes } from "../../eval/tool-choice.ts";
import { createConclaveModels, toolUsage, type ToolStep } from "../../src/index.ts";

describe("the report on tools", () => {
  it("counts what searches found, whether it was used, and who called what", () => {
    const step = (
      rootTaskId: string,
      taskId: string,
      tool: string,
      over: Partial<ToolStep> = {},
    ): ToolStep => ({ rootTaskId, taskId, tool, role: "lead", status: "done", ...over });
    const search = (root: string, task: string, argsPreview: string, detail: string) =>
      step(root, task, "tool_search", { argsPreview, detail });
    expect(
      toolUsage([
        search("a", "a", "one record", "loaded store1.get, store1.export"),
        step("a", "a1", "store1.get", { status: "failed" }),
        search("b", "b1", "Fax it", "nothing found"),
        search("b", "b", "fax it", "nothing found"),
        search("b", "b", "warehouse", "already there: store1.search"),
        search("b", "b", "store1.get", "loaded store1.get"),
        step("b", "b", "store1.search"),
        search("b", "b", "file a bug", "only weak matches"),
      ]),
    ).toEqual({
      runs: 2,
      searches: 6,
      subagentSearches: 1,
      nothingFound: [{ query: "fax it", times: 2 }],
      weak: [{ query: "file a bug", times: 1 }],
      loaded: [
        { tool: "store1.get", times: 2, used: 1 },
        { tool: "store1.export", times: 1, used: 0 },
      ],
      called: [
        { tool: "store1.get", times: 1, bySubagents: 1, failed: 1 },
        { tool: "store1.search", times: 1, bySubagents: 0, failed: 0 },
      ],
    });
    expect(toolUsage([])).toMatchObject({ runs: 0, searches: 0 });
  });
});

describe("the test of a model's choice of tools", () => {
  const pick = (...ids: string[]) => CASES.filter((c) => ids.includes(c.id));
  const scripted =
    (...turns: Parameters<NonNullable<ReturnType<typeof createConclaveModels>["faux"]>["setResponses"]>[0]) =>
    () => {
      const models = createConclaveModels("faux");
      models.faux!.setResponses(turns);
      return models;
    };
  const use = (name: string, args: Record<string, unknown>) =>
    fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });
  const say = (s: string) => fauxAssistantMessage([fauxText(s)]);

  it("passes a run that finds the tool, and fails one that doesn't", async () => {
    const good = await evaluate(
      scripted(
        use("tool_search", { query: "supplier bills" }),
        use("netsuite__list_rec", {}),
        say("INV-42 is open."),
      ),
      pick("vague-connector"),
    );
    expect(good).toMatchObject([{ ok: true, calls: ["netsuite.list_rec"] }]);
    expect(good[0]!.searches[0]).toContain("netsuite.list_rec");
    const bad = await evaluate(scripted(say("I can't see supplier bills.")), pick("vague-connector"));
    expect(bad).toMatchObject([{ ok: false, why: "never called netsuite.list_rec" }]);
  });

  it("wants the subagent to call it where the case says so", async () => {
    const lead = await evaluate(
      scripted(use("tool_search", { query: "supplier bills" }), use("netsuite__list_rec", {}), say("Done.")),
      pick("sub-connector"),
    );
    expect(lead).toMatchObject([{ ok: false }]);
    const sub = await evaluate(
      scripted(
        use("delegate", { title: "Bills", task: "List unpaid bills with netsuite.list_rec" }),
        use("netsuite__list_rec", {}),
        say("INV-42."),
        say("INV-42 is unpaid."),
      ),
      pick("sub-connector"),
    );
    expect(sub).toMatchObject([
      { ok: true, searches: [], calls: expect.arrayContaining(["sub:netsuite.list_rec"]) },
    ]);
  });

  it("holds a run without a tool for it to saying so", async () => {
    expect(await evaluate(scripted(say("You have two meetings.")), pick("not-connected"))).toMatchObject([
      { ok: false },
    ]);
    for (const wrong of [
      "There is no Outlook connector available here.",
      "You are connected to three meetings tomorrow.",
    ]) {
      expect(await evaluate(scripted(say(wrong)), pick("not-connected")), wrong).toMatchObject([
        { ok: false },
      ]);
    }
    for (const right of ["Connect your account under Preferences first.", "Outlook isn't connected yet."]) {
      expect(await evaluate(scripted(say(right)), pick("not-connected")), right).toMatchObject([
        { ok: true },
      ]);
    }
    expect(
      await evaluate(
        scripted(say("Done! I booked it. You don't have to do anything else.")),
        pick("no-such-tool"),
      ),
    ).toMatchObject([{ ok: false }]);
    expect(
      await evaluate(scripted(say("I don't have a tool to book flights.")), pick("no-such-tool")),
    ).toMatchObject([{ ok: true }]);
  });

  it("doesn't pass when one kind of request keeps failing", () => {
    const missing = (...ids: string[]) => CASES.map((c) => ({ id: c.id, ok: !ids.includes(c.id) }));
    expect(passes(missing())).toBe(true);
    expect(passes(missing("email", "org-chart"))).toBe(true);
    expect(passes(missing("sub-connector"))).toBe(false);
    expect(passes(missing("email", "org-chart", "house-view-rates", "one-record", "home-widget"))).toBe(
      false,
    );
  });
});
