import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  CoreClient,
  createConclaveModels,
  fenced,
  isReplaySafe,
  LeaseLost,
  McpBridge,
  MemoryState,
  runHarness,
  type RunDeps,
} from "../src/index.ts";
import { FakeCore, FakeMcp } from "./fakes.ts";

let core: FakeCore;
let store1: FakeMcp;
let actions: FakeMcp;
let sandbox: FakeMcp;
let approved = false;

beforeAll(async () => {
  core = await new FakeCore().start();
  store1 = await new FakeMcp("store1", {
    search: {
      schema: { query: z.string(), limit: z.number().optional() },
      impl: () => ({
        text: JSON.stringify({
          items: [
            { id: "exp-northwind", title: "Northwind exposure", label_id: 7 },
          ],
        }),
        meta: { label_ids: [7] },
      }),
    },
    export: {
      schema: { query: z.string() },
      impl: () => ({
        text: JSON.stringify({ items: [{ artifact_id: "art_1" }] }),
        meta: { label_ids: [7], artifact_ids: ["art_1"] },
      }),
    },
  }).start();
  actions = await new FakeMcp("actions", {
    email_send: {
      schema: {
        to: z.array(z.string()),
        subject: z.string(),
        body: z.string(),
      },
      impl: () =>
        approved
          ? {
              text: JSON.stringify({ status: "queued", outbox_id: "out_1" }),
              meta: { approval_id: "apr_1" },
            }
          : {
              text: JSON.stringify({
                status: "approval_required",
                approval_id: "apr_1",
              }),
              meta: { status: "approval_required", approval_id: "apr_1" },
            },
    },
  }).start();
  sandbox = await new FakeMcp("sandbox", {
    python: {
      schema: { code: z.string() },
      impl: () => ({
        text: JSON.stringify({
          items: [{ stdout: "15000000\n", exit_code: 0 }],
        }),
        meta: { label_ids: [7] },
      }),
    },
    export: {
      schema: { path: z.string() },
      impl: () => ({
        text: JSON.stringify({ items: [{ artifact_id: "art_chart" }] }),
        meta: { label_ids: [7], artifact_ids: ["art_chart"] },
      }),
    },
    list_files: { schema: {}, impl: () => ({ text: "{}" }) },
  }).start();
});

afterAll(() => {
  for (const s of [core, store1, actions, sandbox]) s?.stop();
});

function deps(
  models = createConclaveModels("faux"),
): RunDeps & { state: MemoryState } {
  const state = new MemoryState();
  return {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({
      store1: store1.url,
      actions: actions.url,
      sandbox: sandbox.url,
    }),
    models,
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    state,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-harness-")),
  };
}

describe("runHarness", () => {
  it("mints a token per call for exactly that tool and task, and answers", async () => {
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("store1__search", { query: "Northwind" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Northwind exposure (exp-northwind)")]),
    ]);
    const task = core.root("researcher");
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Northwind?", workflowId: "wf-1" },
      d,
    );
    expect(out).toEqual({
      kind: "done",
      text: "Northwind exposure (exp-northwind)",
      artifacts: [],
    });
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

    approved = true;
    const second = await runHarness(
      {
        ...input,
        decisions: [
          { approvalId: "apr_1", piTaskId: park!.piTaskId, status: "approved" },
        ],
      },
      d,
    );
    expect(second).toMatchObject({ kind: "done", text: "Sent." });
    expect(actions.calls.filter((c) => c.task === task.task_id)).toHaveLength(
      2,
    );
  });

  it("delegates to a child task whose scope is narrowed by core and propagates exported artifacts", async () => {
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("delegate", {
            role: "analyst",
            task: "Sum the Northwind positions",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("sandbox__python", { code: "print(1)" }),
          fauxToolCall("sandbox__export", { path: "chart.png" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("15,000,000")]),
      fauxAssistantMessage([fauxText("The analyst says 15,000,000.")]),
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
      text: "The analyst says 15,000,000.",
      artifacts: ["art_chart"],
    });
    const child = [...core.tasks.values()].find(
      (t) => t.parent_task_id === task.task_id,
    )!;
    expect(child.agent_role).toBe("analyst");
    expect(child.scope).toContain("sandbox.*");
    expect(child.scope).not.toContain("actions.email_send");
    expect(core.mints).toContainEqual({
      task: child.task_id,
      tool: "sandbox.python",
    });
    expect(core.statuses).toContainEqual({
      task: child.task_id,
      status: "done",
    });
    expect((await d.state.listSteps(task.task_id)).length).toBeGreaterThan(0);
  });

  it("marks only read-only data tools replay-safe and never promotes actions or sandbox mutations", () => {
    expect(isReplaySafe("store1.search")).toBe(true);
    expect(isReplaySafe("docs.read")).toBe(true);
    expect(isReplaySafe("sandbox.exec")).toBe(false);
    expect(isReplaySafe("sandbox.python")).toBe(false);
    expect(isReplaySafe("sandbox.export")).toBe(false);
    expect(isReplaySafe("sandbox.render_deliverable")).toBe(false);
    expect(isReplaySafe("actions.email_send")).toBe(false);
    // Even if misconfigured in dynamic runtimeConfig, actions.* and mutating sandbox tools stay unsafe.
    const badExtra = new Set([
      "actions.email_send",
      "sandbox.exec",
      "sandbox.export",
      "sandbox.render_deliverable",
      "custom.read",
    ]);
    expect(isReplaySafe("actions.email_send", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.exec", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.export", badExtra)).toBe(false);
    expect(isReplaySafe("sandbox.render_deliverable", badExtra)).toBe(false);
    expect(isReplaySafe("custom.read", badExtra)).toBe(true);
  });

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
    approved = false;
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

    // Second worker (new models & bridge instances, sharing harnessDir & state) takes over with lease token 2.
    approved = true;
    const d2: RunDeps = {
      ...deps(),
      leases: d1.leases,
      parks: d1.parks,
      steps: d1.steps,
      steers: d1.steers,
      harnessDir: d1.harnessDir,
    };
    d2.models.faux!.setResponses([
      fauxAssistantMessage([fauxText("Completed on worker 2.")]),
    ]);
    const callsBefore = actions.calls.filter(
      (c) => c.task === task.task_id,
    ).length;
    const second = await runHarness(
      {
        ...input,
        decisions: [
          { approvalId: "apr_1", piTaskId: park!.piTaskId, status: "approved" },
        ],
      },
      d2,
    );
    expect(second).toMatchObject({
      kind: "done",
      text: "Completed on worker 2.",
    });
    expect(
      actions.calls.filter((c) => c.task === task.task_id).length - callsBefore,
    ).toBe(1);
  });

  it("tells the model a stopped task must end, and terminates on MintDenied mid-turn", async () => {
    const d = deps();
    const task = core.root("researcher");
    await d.bridge.list(
      "store1",
      async () => `tok|${task.task_id}|store1.search`,
    );
    let secondModelCalled = false;
    // Cancel the task only AFTER the first model request fires (simulating mid-turn revocation right before mint).
    d.models.faux!.setResponses([
      () => {
        core.tasks.get(task.task_id)!.status = "cancelled";
        return fauxAssistantMessage(
          [fauxToolCall("store1__search", { query: "x" })],
          { stopReason: "toolUse" },
        );
      },
      () => {
        secondModelCalled = true;
        return fauxAssistantMessage([
          fauxText("Should not reach second model call"),
        ]);
      },
    ]);
    const callsBefore = store1.calls.length;
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "x", workflowId: "wf-4" },
      d,
    );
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
    expect(out.kind === "done" && out.text).toContain(
      "Northwind exposure (exp-northwind)",
    );
  });

  it("enforces declarative approval policies on any tool (with call_id binding) without workflow changes", async () => {
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("store1__export", { query: "Northwind" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([
        fauxText("Exported Northwind after policy approval."),
      ]),
    ]);
    const task = core.root("lead");
    core.toolGates.set("store1.export", {
      approvalId: "apr_pol_1",
      status: "approval_required",
    });
    try {
      const input = {
        rootTaskId: task.task_id,
        prompt: "Export Northwind",
        workflowId: "wf-pol",
      };
      const first = await runHarness(input, d);
      expect(first).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
      const park = await d.state.lookup("apr_pol_1");
      expect(park?.workflowId).toBe("wf-pol");
      expect(core.gateCalls.at(-1)?.call_id).toBeTruthy();

      core.toolGates.set("store1.export", {
        approvalId: "apr_pol_1",
        status: "approved",
      });
      const second = await runHarness(
        {
          ...input,
          decisions: [
            {
              approvalId: "apr_pol_1",
              piTaskId: park!.piTaskId,
              status: "approved",
            },
          ],
        },
        d,
      );
      expect(second).toMatchObject({
        kind: "done",
        text: "Exported Northwind after policy approval.",
        artifacts: ["art_1"],
      });
    } finally {
      core.toolGates.delete("store1.export");
    }
  });

  it("fails closed when checkToolApproval returns 404 or missing status and tracks parallel parked calls", async () => {
    const badClient = new CoreClient({
      sessionUrl: `${core.url}/missing-prefix`,
      brokerUrl: core.url,
    });
    await expect(
      badClient.checkToolApproval("t_1", "store1.export", {}),
    ).rejects.toThrow(/check-tool-approval failed: 404/);

    const state = new MemoryState();
    await state.record("apr_shared", "wf-par", "10");
    await state.record("apr_shared", "wf-par", "11");
    expect(await state.lookupAll("apr_shared")).toEqual([
      { workflowId: "wf-par", piTaskId: "10" },
      { workflowId: "wf-par", piTaskId: "11" },
    ]);
  });

  it("H3: refuses execution when woken with declined ApprovalDecided even if policy was paused mid-wait", async () => {
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("store1__export", { query: "Northwind" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Export was declined, stopping.")]),
    ]);
    const task = core.root("lead");
    core.toolGates.set("store1.export", {
      approvalId: "apr_dec_1",
      status: "approval_required",
    });
    const callsBefore = store1.calls.length;
    try {
      const input = {
        rootTaskId: task.task_id,
        prompt: "Export Northwind",
        workflowId: "wf-dec",
      };
      const first = await runHarness(input, d);
      expect(first).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
      const park = await d.state.lookup("apr_dec_1");
      // Policy paused while approval was pending -> checkToolApproval would now return "ok"!
      core.toolGates.delete("store1.export");
      const second = await runHarness(
        {
          ...input,
          decisions: [
            {
              approvalId: "apr_dec_1",
              piTaskId: park!.piTaskId,
              status: "declined",
            },
          ],
        },
        d,
      );
      expect(second).toMatchObject({ kind: "done" });
      // Declined tool MUST NOT execute on wake!
      expect(store1.calls.length).toBe(callsBefore);
    } finally {
      core.toolGates.delete("store1.export");
    }
  });
});

describe("leases", () => {
  it("a second worker can't take a live lease, and a writer whose lease lapsed can't commit", async () => {
    const state = new MemoryState();
    const lease = await state.acquire("t", "a");
    await expect(state.acquire("t", "b")).rejects.toThrow(/running elsewhere/);
    const calls: string[] = [];
    const storage = fenced(
      { commit: async () => calls.push("commit") } as any,
      lease,
    );
    await storage.commit([], () => {}, undefined as any);
    await lease.release();
    expect(() => storage.commit([], () => {}, undefined as any)).toThrow(
      LeaseLost,
    );
    expect(calls).toEqual(["commit"]);
    await expect(state.acquire("t", "b")).resolves.toMatchObject({ token: 2 });
  });
});
