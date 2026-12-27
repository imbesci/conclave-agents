import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  Harness,
  type UsageState,
} from "@earendil-works/pi-durable";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  CoreClient,
  createConclaveModels,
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
let emailApproved = false;

beforeAll(async () => {
  core = await new FakeCore().start();
  store1 = await new FakeMcp("store1", {
    search: {
      schema: { query: z.string(), limit: z.number().optional() },
      impl: () => ({
        text: JSON.stringify({
          items: [{ id: "exp-1", title: "Northwind exposure", label_id: 7 }],
        }),
        meta: { label_ids: [7] },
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
        emailApproved
          ? {
              text: JSON.stringify({ status: "queued", outbox_id: "out_1" }),
              meta: { approval_id: "apr_tb_1" },
            }
          : {
              text: JSON.stringify({
                status: "approval_required",
                approval_id: "apr_tb_1",
              }),
              meta: { status: "approval_required", approval_id: "apr_tb_1" },
            },
    },
  }).start();
  sandbox = await new FakeMcp("sandbox", {
    python: {
      schema: { code: z.string() },
      impl: () => ({
        text: JSON.stringify({
          items: [{ stdout: "42\n", exit_code: 0 }],
        }),
        meta: { label_ids: [7] },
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
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-token-budget-")),
  };
}

describe("division token budget enforcement", () => {
  it("stops an active run when counted tokens reach the budget with a clear reason", async () => {
    const d = deps();
    let secondTurnCalled = false;
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxText("X".repeat(2000)),
          fauxToolCall("store1__search", { query: "Northwind" }),
        ],
        { stopReason: "toolUse" },
      ),
      () => {
        secondTurnCalled = true;
        return fauxAssistantMessage([fauxText("Should never reach turn 2")]);
      },
    ]);
    const task = core.root("researcher");
    task.token_budget = 1_000;

    const out = await runHarness(
      {
        rootTaskId: task.task_id,
        prompt: "P".repeat(2400),
        workflowId: "wf-tb-over",
      },
      d,
    );
    expect(out).toMatchObject({
      kind: "failed",
      reason: "it reached this division's limit of 1,000 tokens per task",
    });
    expect(secondTurnCalled).toBe(false);
  });

  it("counts subagent usage toward the task tree budget and aborts promptly", async () => {
    const d = deps();
    let subagentSecondTurn = false;
    let rootSecondTurn = false;
    // Root turn 1 uses a small prompt (~400-600 tokens) and delegates to a subagent.
    // The subagent's turn 1 produces a large output (~2,000 tokens) pushing total past the 1,500 budget.
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("delegate", {
            title: "Northwind exposure",
            task: "Search Northwind exposure",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxText("S".repeat(8000)),
          fauxToolCall("store1__search", { query: "Northwind" }),
        ],
        { stopReason: "toolUse" },
      ),
      () => {
        subagentSecondTurn = true;
        return fauxAssistantMessage([fauxText("Subagent final answer")]);
      },
      () => {
        rootSecondTurn = true;
        return fauxAssistantMessage([fauxText("Root final answer")]);
      },
    ]);
    const task = core.root("lead");
    task.token_budget = 1_500;

    const out = await runHarness(
      {
        rootTaskId: task.task_id,
        prompt: "Delegate Northwind calculation",
        workflowId: "wf-tb-subagent",
      },
      d,
    );
    expect(out).toMatchObject({
      kind: "failed",
      reason: "it reached this division's limit of 1,500 tokens per task",
    });
    expect(subagentSecondTurn).toBe(false);
    expect(rootSecondTurn).toBe(false);
  });

  it("does not count cacheRead toward the budget (even when totalTokens exceeds it)", async () => {
    const d = deps();
    // Large initial prompt (~2,000 tokens) is written to cache on turn 1 (~2,000 cacheWrite),
    // then read from cache on turns 2 and 3 (~2,000 cacheRead each -> totalTokens > 6,000),
    // while counted tokens (input + output + cacheWrite) stay well below 3,500.
    const bigPrompt = "C".repeat(8000);
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("store1__search", { query: "q1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("store1__search", { query: "q2" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Done within non-cacheRead budget.")]),
    ]);
    const task = core.root("researcher");
    task.token_budget = 3_500;

    const out = await runHarness(
      {
        rootTaskId: task.task_id,
        prompt: bigPrompt,
        workflowId: "wf-tb-cache-read",
      },
      d,
    );
    expect(out).toMatchObject({
      kind: "done",
      text: "Done within non-cacheRead budget.",
      artifacts: [],
    });

    // Read durable usage from storage to verify totalTokens > budget while counted tokens < budget.
    const storage = await openNodeJsonlStorage(
      join(d.harnessDir, task.task_id),
      BACKGROUND_CONTEXT,
      { readOnly: true },
    );
    const reader = await Harness.open(
      storage,
      { models: d.models.models, registry: createRegistry(), readOnly: true },
      BACKGROUND_CONTEXT,
    );
    let usage: UsageState;
    try {
      usage = await reader.usage(BACKGROUND_CONTEXT);
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }
    const first = Object.values(usage.models)[0];
    expect(first).toBeDefined();
    expect(first!.cacheRead).toBeGreaterThan(2_000);
    expect(first!.totalTokens).toBeGreaterThan(task.token_budget);
    expect(
      first!.input + first!.output + first!.cacheWrite,
    ).toBeLessThan(task.token_budget);
  });

  it("treats null and absent token_budget as unlimited", async () => {
    for (const budget of [null, undefined] as const) {
      const d = deps();
      d.models.faux!.setResponses([
        fauxAssistantMessage(
          [
            fauxText("U".repeat(4000)),
            fauxToolCall("store1__search", { query: "unlimited" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Completed without limit.")]),
      ]);
      const task = core.root("researcher");
      task.token_budget = budget;

      const out = await runHarness(
        {
          rootTaskId: task.task_id,
          prompt: "U".repeat(4000),
          workflowId: `wf-tb-unlimited-${String(budget)}`,
        },
        d,
      );
      expect(out).toMatchObject({
        kind: "done",
        text: "Completed without limit.",
        artifacts: [],
      });
    }
  });

  it("delivers a completed final answer even if that last response crossed the budget", async () => {
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage([
        fauxText(`Final completed answer ${"F".repeat(4000)}`),
      ]),
    ]);
    const task = core.root("researcher");
    task.token_budget = 100;

    const out = await runHarness(
      {
        rootTaskId: task.task_id,
        prompt: "Give me the final answer directly",
        workflowId: "wf-tb-final-answer",
      },
      d,
    );
    expect(out.kind).toBe("done");
    expect(out.kind === "done" && out.text).toContain("Final completed answer");
  });

  it("fails on re-activation with a spent budget without making another model call", async () => {
    emailApproved = false;
    const d1 = deps();
    d1.models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxText("A".repeat(2400)),
          fauxToolCall("actions__email_send", {
            to: ["ben"],
            subject: "Budget check",
            body: "Pending approval",
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const task = core.root("lead");
    // Generous budget during activation 1 so it parks cleanly on approval.
    task.token_budget = 20_000;
    const input = {
      rootTaskId: task.task_id,
      prompt: "Send email to ben",
      workflowId: "wf-tb-reactivate",
    };

    const first = await runHarness(input, d1);
    expect(first).toMatchObject({ kind: "asleep", pendingApprovals: 1 });
    const park = await d1.state.lookup("apr_tb_1");
    expect(park).toBeDefined();

    // Division admin lowers the budget below what activation 1 already spent (~800+ tokens).
    task.token_budget = 500;
    emailApproved = true;

    let resumedModelCalled = false;
    const d2: RunDeps = {
      ...deps(),
      leases: d1.leases,
      parks: d1.parks,
      steps: d1.steps,
      steers: d1.steers,
      harnessDir: d1.harnessDir,
    };
    d2.models.faux!.setResponses([
      () => {
        resumedModelCalled = true;
        return fauxAssistantMessage([fauxText("Should never be called")]);
      },
    ]);
    const emailCallsBefore = actions.calls.filter(
      (c) => c.task === task.task_id,
    ).length;

    const second = await runHarness(
      {
        ...input,
        decisions: [
          {
            approvalId: "apr_tb_1",
            piTaskId: park!.piTaskId,
            status: "approved",
          },
        ],
      },
      d2,
    );
    expect(second).toMatchObject({
      kind: "failed",
      reason: "it reached this division's limit of 500 tokens per task",
    });
    expect(resumedModelCalled).toBe(false);
    expect(
      actions.calls.filter((c) => c.task === task.task_id).length,
    ).toBe(emailCallsBefore);
  });

  it("does not crash or reject unhandled when harness.usage() fails", async () => {
    const d = deps();
    d.models.faux!.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("store1__search", { query: "resilience" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Still finished cleanly.")]),
    ]);
    const task = core.root("researcher");
    task.token_budget = 1_000;

    const origOpen = Harness.open.bind(Harness);
    const spy = vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
      const h = await origOpen(...args);
      vi.spyOn(h, "usage").mockRejectedValue(
        new Error("transient usage read error"),
      );
      return h;
    });
    try {
      const out = await runHarness(
        {
          rootTaskId: task.task_id,
          prompt: "Check resilience",
          workflowId: "wf-tb-usage-err",
        },
        d,
      );
      expect(out).toMatchObject({
        kind: "done",
        text: "Still finished cleanly.",
        artifacts: [],
      });
    } finally {
      spy.mockRestore();
    }
  });
});
