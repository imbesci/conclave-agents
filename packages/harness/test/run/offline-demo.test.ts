import { describe, expect, it } from "vitest";

import { DEMO_LABEL, DEMO_NOTICE } from "../../src/models/scripted/demo.ts";
import { planner } from "../../src/models/scripted/planner.ts";

const TOOLS = [
  "artifacts__create",
  "artifacts__read",
  "artifacts__revise",
  "sandbox__render_deliverable",
  "store1__search",
];

function ask(prompt: string, results: { toolName: string; content: string }[] = []): any[] {
  const messages = [
    { role: "system", content: "", toolsAdded: TOOLS.map((name) => ({ name })) },
    { role: "user", content: prompt },
    ...results.map((r) => ({ role: "toolResult", ...r })),
  ];
  return (planner as any)({ messages }).content;
}

describe("the offline demo", () => {
  it.each([
    "Build a waterfall chart of Harbor leverage",
    "Show the exposure mix as a donut chart",
    "Plot the EBITDA trend as a line chart",
    "Make a bar chart of Harbor facilities",
    "Create an HTML brief dashboard for Harbor credit",
    "Generate an Excel xlsx financial model for Harbor",
    "Generate a pdf IC memo for Harbor",
  ])("marks what it makes up: %s", (prompt) => {
    const made = ask(prompt).filter(
      (c) => c.name === "artifacts__create" || c.name === "sandbox__render_deliverable",
    );
    expect(made).toHaveLength(1);
    expect(made[0].arguments.title).toBe(DEMO_LABEL);
    const all = JSON.stringify(made[0].arguments);
    expect(all).not.toMatch(/Northwind|Harbor|traced to|verified/i);
    if (made[0].arguments.content) expect(made[0].arguments.content).toContain(DEMO_LABEL);
  });

  it("says that it is a demo in every answer", () => {
    const [answer] = ask("What do we know about Harbor?", [
      {
        toolName: "store1__search",
        content: JSON.stringify({ items: [{ id: "exp-1", title: "Harbor exposure" }] }),
      },
    ]);
    expect(answer.text.startsWith(DEMO_NOTICE)).toBe(true);
    expect(answer.text).toContain("Harbor exposure (exp-1)");
  });

  it("changes no figure nobody asked it to change", () => {
    const chart = JSON.stringify({ type: "line", title: "Harbor leverage", data: [{ q: "Q1", v: 4.1 }] });
    const [call] = ask("Revise artifact art_7 to look nicer", [
      {
        toolName: "artifacts__read",
        content: JSON.stringify({ artifact_id: "art_7", render_mode: "chart", inline_content: chart }),
      },
    ]);
    const [edit] = call.arguments.edits;
    const revised = JSON.parse(chart.replace(edit.find, edit.replace));
    expect(revised).toEqual({ ...JSON.parse(chart), title: "Harbor leverage (demo revision)" });
  });
});
