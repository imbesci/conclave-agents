import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { createConclaveModels, runHarness, type RunDeps } from "../../src/index.ts";
import { core, store1, actions, approved, deps, setApproved } from "./setup.ts";

describe("runHarness", () => {
  it("aborts immediately when the cancellation signal fires", async () => {
    const d = deps();
    const ac = new AbortController();
    ac.abort();
    const task = core.root("researcher");
    const out = await runHarness(
      {
        rootTaskId: task.task_id,
        prompt: "Northwind?",
        workflowId: "wf-cancel",
      },
      { ...d, signal: ac.signal },
    );
    expect(out).toEqual({ kind: "cancelled" });
  });

  it("resumes on a different worker after lease handoff with no duplicated action", async () => {
    setApproved(false);
    const d1 = deps();
    d1.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("actions__email_send", {
            to: ["ben"],
            subject: "handoff",
            body: "body",
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const task = core.root("lead");
    const input = {
      rootTaskId: task.task_id,
      prompt: "Email ben handoff",
      workflowId: "wf-handoff",
    };
    const first = await runHarness(input, d1);
    expect(first).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
    const park = await d1.state.lookup("apr_1");

    setApproved(true);
    const d2: RunDeps = {
      ...deps(),
      leases: d1.leases,
      parks: d1.parks,
      steps: d1.steps,
      steers: d1.steers,
      harnessDir: d1.harnessDir,
    };
    d2.models.faux!.setResponses([fauxAssistantMessage([fauxText("Completed on worker 2.")])]);
    const callsBefore = actions.calls.filter((c) => c.task === task.task_id).length;
    const second = await runHarness(
      {
        ...input,
        decisions: [{ approvalId: "apr_1", piTaskId: park!.piTaskId, status: "approved" }],
      },
      d2,
    );
    expect(second).toMatchObject({
      kind: "done",
      text: "Completed on worker 2.",
    });
    expect(actions.calls.filter((c) => c.task === task.task_id).length - callsBefore).toBe(1);
  });

  it("tells the model a stopped task must end, and terminates on MintDenied mid-turn", async () => {
    const d = deps();
    const task = core.root("researcher");
    await d.bridge.list("store1", async () => `tok|${task.task_id}|store1.search`);
    let secondModelCalled = false;
    d.models.faux!.setResponses([
      () => {
        core.tasks.get(task.task_id)!.status = "cancelled";
        return fauxAssistantMessage([fauxToolCall("store1__search", { query: "x" })], {
          stopReason: "toolUse",
        });
      },
      () => {
        secondModelCalled = true;
        return fauxAssistantMessage([fauxText("Should not reach second model call")]);
      },
    ]);
    const callsBefore = store1.calls.length;
    const out = await runHarness({ rootTaskId: task.task_id, prompt: "x", workflowId: "wf-4" }, d);
    expect(out.kind).toBe("cancelled");
    expect(store1.calls.length).toBe(callsBefore);
    expect(secondModelCalled).toBe(false);
  });

  it("the scripted planner searches what it has and summarises it", async () => {
    const d = deps(createConclaveModels("scripted"));
    const task = core.root("researcher");
    const out = await runHarness(
      {
        rootTaskId: task.task_id,
        prompt: "What do we know about Northwind?",
        workflowId: "wf-5",
      },
      d,
    );
    expect(out.kind).toBe("done");
    expect(out.kind === "done" && out.text).toContain("Northwind exposure (exp-northwind)");
  });
});
