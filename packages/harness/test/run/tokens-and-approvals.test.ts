import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { AGENTS } from "@conclave/agent-defs";
import { describe, expect, it } from "vitest";
import { ConclaveSeen, runHarness } from "../../src/index.ts";
import { core, store1, actions, approved, deps, setApproved } from "./setup.ts";

describe("runHarness", () => {
  async function delegatedFile(workflowId: string, finish: ReturnType<typeof fauxAssistantMessage>) {
    const d = deps();
    let toLead = "";
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("delegate", { title: "Find it", task: "Find it" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("store1__search", { query: "with files" })], {
        stopReason: "toolUse",
      }),
      finish,
      (ctx) => {
        toLead = JSON.stringify(ctx.messages.at(-1));
        return fauxAssistantMessage([fauxText("Lead's answer.")]);
      },
    ]);
    const task = core.root("lead");
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "Go", workflowId }, d);
    const child = [...core.tasks.values()].find((t) => t.parent_task_id === task.task_id)!;
    const storage = await openNodeJsonlStorage(join(d.harnessDir, task.task_id), BACKGROUND_CONTEXT, {
      readOnly: true,
    });
    const reader = await Harness.open(
      storage,
      { models: d.models.models, registry: createRegistry(), readOnly: true },
      BACKGROUND_CONTEXT,
    );
    try {
      const lead = await reader.root(BACKGROUND_CONTEXT);
      const seen = await reader.snapshot(ConclaveSeen, lead.id, BACKGROUND_CONTEXT);
      return { out, toLead, labels: seen?.labelIds, child };
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }
  }

  it("mints a token per call for exactly that tool and task, and answers", async () => {
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("store1__search", { query: "Northwind" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Northwind exposure (exp-northwind)")]),
    ]);
    const task = core.root("researcher");
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "Northwind?", workflowId: "wf-1" }, d);
    expect(out).toMatchObject({
      kind: "done",
      text: "Northwind exposure (exp-northwind)",
      artifacts: [],
    });
    expect(out.kind === "done" && out.usage && out.usage.latency_ms >= 0).toBe(true);
    expect(core.mints).toContainEqual({
      task: task.task_id,
      tool: "store1.search",
    });
    expect(store1.calls.at(-1)).toMatchObject({
      tool: "search",
      task: task.task_id,
    });
  });

  it("parks on an approval with no process held, then resumes when it's decided", async () => {
    const d = deps();
    d.models.faux!.setResponses([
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
      fauxAssistantMessage([fauxText("Sent.")]),
    ]);
    const task = core.root("lead");
    const input = {
      rootTaskId: task.task_id,
      prompt: "Email ben",
      workflowId: "wf-2",
    };
    const first = await runHarness(input, d);
    expect(first).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
    const park = await d.state.lookup("apr_1");
    expect(park?.workflowId).toBe("wf-2");

    setApproved(true);
    const second = await runHarness(
      {
        ...input,
        decisions: [{ approvalId: "apr_1", piTaskId: park!.piTaskId, status: "approved" }],
      },
      d,
    );
    expect(second).toMatchObject({ kind: "done", text: "Sent." });
    expect(actions.calls.filter((c) => c.task === task.task_id)).toHaveLength(2);
  });

  it("executes sandbox tools directly on lead without delegating to analyst", async () => {
    expect(AGENTS.lead.delegates).not.toContain("analyst");
    expect("directTools" in AGENTS.lead).toBe(false);
    expect(AGENTS.lead.tools).toContain("sandbox.*");
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("sandbox__python", { code: "print(1)" }),
          fauxToolCall("sandbox__export", { path: "chart.png" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Total is 15,000,000.")]),
    ]);
    const task = core.root("lead");
    const out = await runHarness(
      {
        rootTaskId: task.task_id,
        prompt: "Total Northwind?",
        workflowId: "wf-3-direct",
      },
      d,
    );
    expect(out).toMatchObject({
      kind: "done",
      text: "Total is 15,000,000.",
      artifacts: ["art_chart"],
    });
    expect([...core.tasks.values()].filter((t) => t.parent_task_id === task.task_id)).toEqual([]);
    expect(core.mints).toContainEqual({
      task: task.task_id,
      tool: "sandbox.python",
    });
  });

  it("delegates to a child task with the scope core gives it", async () => {
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("delegate", {
            title: "Find Northwind exposure",
            task: "Find Northwind exposure",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("store1__search", { query: "Northwind" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("15,000,000")]),
      fauxAssistantMessage([fauxText("The subagent found 15,000,000.")]),
    ]);
    const task = core.root("lead");
    const out = await runHarness(
      {
        rootTaskId: task.task_id,
        prompt: "Total Northwind?",
        workflowId: "wf-3",
      },
      d,
    );
    expect(out).toMatchObject({
      kind: "done",
      text: "The subagent found 15,000,000.",
    });
    const child = [...core.tasks.values()].find((t) => t.parent_task_id === task.task_id)!;
    expect(child.agent_role).toBe("subagent");
    expect(child.scope).toContain("store1.search");
    expect(child.scope).toEqual([...task.scope].sort());
    expect(core.mints).toContainEqual({
      task: child.task_id,
      tool: "store1.search",
    });
    expect(core.statuses).toContainEqual({
      task: child.task_id,
      status: "done",
    });
    expect((await d.state.listSteps(task.task_id)).length).toBeGreaterThan(0);
  });

  it("passes a finished subagent's labels and files back to the lead", async () => {
    const { out, toLead, labels, child } = await delegatedFile(
      "wf-sub-ok",
      fauxAssistantMessage([fauxText("Found it.")]),
    );
    expect(out).toMatchObject({ kind: "done", text: "Lead's answer.", artifacts: ["art_partial"] });
    expect(labels).toEqual([7, 9]);
    expect(toLead).toContain("Found it.");
    expect(toLead).not.toContain("withheld");
    expect(core.statuses).toContainEqual({ task: child.task_id, status: "done" });
  });

  it("keeps a failed subagent's labels but withholds its partial files, and says so", async () => {
    const { out, toLead, labels, child } = await delegatedFile(
      "wf-sub-failed",
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid request" }),
    );
    expect(out).toMatchObject({ kind: "done", text: "Lead's answer.", artifacts: [] });
    expect(labels).toEqual([7, 9]);
    expect(toLead).toContain("could not finish");
    expect(toLead).toContain("1 partial file was withheld because the subagent did not finish cleanly");
    expect(toLead).not.toContain("art_partial");
    expect(core.statuses).toContainEqual({ task: child.task_id, status: "failed" });
  });
});
