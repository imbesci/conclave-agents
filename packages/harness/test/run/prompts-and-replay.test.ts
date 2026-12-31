import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AGENTS, chatRun } from "@conclave/agent-defs";
import { describe, expect, it } from "vitest";
import { forRun, isReplaySafe, runHarness } from "../../src/index.ts";
import { core, deps } from "./setup.ts";

describe("runHarness", () => {
  it("offers a subagent no way to reset a sandbox, and a lead no way to copy from one", () => {
    const tools = ["sandbox__python", "sandbox__reset", "sandbox__release", "sandbox__seed_from_parent"].map(
      (name) => ({ name }) as Parameters<typeof forRun>[0][number],
    );
    expect(forRun(tools, "child").map((t) => t.name)).toEqual([
      "sandbox__python",
      "sandbox__seed_from_parent",
    ]);
    expect(forRun(tools, "root").map((t) => t.name)).toEqual([
      "sandbox__python",
      "sandbox__reset",
      "sandbox__release",
    ]);
  });

  it("marks only read-only data tools replay-safe and never promotes actions or sandbox mutations", () => {
    expect(isReplaySafe("store1.search")).toBe(true);
    expect(isReplaySafe("docs.read")).toBe(true);
    expect(isReplaySafe("sandbox.office_inspect")).toBe(true);
    expect(isReplaySafe("sandbox.office_export_html")).toBe(true);
    expect(isReplaySafe("sandbox.exec")).toBe(false);
    expect(isReplaySafe("sandbox.python")).toBe(false);
    expect(isReplaySafe("sandbox.export")).toBe(false);
    expect(isReplaySafe("sandbox.office_create")).toBe(false);
    expect(isReplaySafe("sandbox.office_mutate")).toBe(false);
    expect(isReplaySafe("sandbox.render_deliverable")).toBe(false);
    expect(isReplaySafe("sandbox.reset")).toBe(false);
    expect(isReplaySafe("sandbox.seed_from_parent")).toBe(false);
    expect(isReplaySafe("actions.email_send")).toBe(false);
    const badExtra = new Set([
      "actions.email_send",
      "sandbox.exec",
      "sandbox.export",
      "sandbox.office_create",
      "sandbox.office_mutate",
      "sandbox.render_deliverable",
      "sandbox.reset",
      "sandbox.seed_from_parent",
      "custom.read",
    ]);
    expect(isReplaySafe("actions.email_send", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.exec", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.export", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.office_create", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.office_mutate", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.render_deliverable", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.reset", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.seed_from_parent", badExtra)).toBe(false);
    expect(isReplaySafe("custom.read", badExtra)).toBe(true);
  });

  it("ships empty default chat prompts and applies platform_config system_prompts live", async () => {
    for (const role of ["lead", "researcher", "reviewer", "analyst"] as const) {
      expect(AGENTS[role].instructions).toBe("");
    }
    const systemText = (ctx: { messages: readonly { role: string }[] }) =>
      JSON.stringify(ctx.messages.filter((m) => m.role === "system"));
    const seenPrompts: string[] = [];
    const d1 = deps();
    d1.models.faux!.setResponses([
      (ctx) => {
        seenPrompts.push(systemText(ctx));
        return fauxAssistantMessage([fauxText("No prompt response.")]);
      },
    ]);
    const t1 = core.root("lead");
    const out1 = await runHarness(
      { rootTaskId: t1.task_id, prompt: "Hello", workflowId: "wf-no-prompt" },
      d1,
    );
    expect(out1).toMatchObject({ kind: "done", text: "No prompt response." });
    expect(seenPrompts[0]).not.toContain("<instructions>");

    const prevOverride = core.runtimeConfigOverride;
    core.runtimeConfigOverride = {
      system_prompts: {
        lead: "CUSTOM_LEAD_PROMPT_XYZ",
        subagent: "CUSTOM_SUBAGENT_PROMPT_ABC",
      },
    };
    try {
      const customSeen: string[] = [];
      const d2 = deps();
      d2.models.faux!.setResponses([
        (ctx) => {
          customSeen.push(systemText(ctx));
          return fauxAssistantMessage(
            [fauxToolCall("delegate", { title: "Check Northwind", task: "Check Northwind" })],
            { stopReason: "toolUse" },
          );
        },
        (ctx) => {
          customSeen.push(systemText(ctx));
          return fauxAssistantMessage([fauxText("Found it.")]);
        },
        () => fauxAssistantMessage([fauxText("Done with custom prompts.")]),
      ]);
      const t2 = core.root("lead");
      const out2 = await runHarness(
        { rootTaskId: t2.task_id, prompt: "Check", workflowId: "wf-custom-prompt" },
        d2,
      );
      expect(out2).toMatchObject({ kind: "done", text: "Done with custom prompts." });
      expect(customSeen[0]).toContain("CUSTOM_LEAD_PROMPT_XYZ");
      expect(customSeen[1]).toContain("CUSTOM_SUBAGENT_PROMPT_ABC");
    } finally {
      core.runtimeConfigOverride = prevOverride;
    }
  });

  it("adds a mode's instructions to the root agent, and an admin's words replace them", async () => {
    expect(chatRun("analyst")).toEqual({ role: "lead", mode: "sandbox" });
    expect(chatRun("lead")).toEqual({ role: "lead" });
    expect(chatRun("watcher")).toEqual({ role: "watcher" });
    const seen: string[] = [];
    const run = async (mode: string) => {
      const d = deps();
      d.models.faux!.setResponses([
        (ctx) => {
          seen.push(JSON.stringify(ctx.messages.filter((m) => m.role === "system")));
          return fauxAssistantMessage([fauxText("Ok.")]);
        },
      ]);
      const t = core.root("lead");
      await runHarness(
        { rootTaskId: t.task_id, prompt: "Hi", workflowId: `wf-mode-${seen.length}`, mode },
        d,
      );
    };
    const before = core.runtimeConfigOverride;
    try {
      await run("audit");
      core.runtimeConfigOverride = { system_prompts: { lead: "HOUSE_STYLE", mode_audit: "OUR_AUDIT_RULES" } };
      await run("audit");
      await run("nonsense");
    } finally {
      core.runtimeConfigOverride = before;
    }
    expect(seen[0]).toContain("The person chose Audit");
    expect(seen[1]).toContain("HOUSE_STYLE");
    expect(seen[1]).toContain("OUR_AUDIT_RULES");
    expect(seen[1]).not.toContain("The person chose Audit");
    expect(seen[2]).not.toContain("OUR_AUDIT_RULES");
  });
});
