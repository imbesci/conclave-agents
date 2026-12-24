/** Checking answers: the per-run flag reaches core, and a checker run returns its findings claim by claim. */
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";

import { agent } from "@conclave/agent-defs";

import { CoreClient, createConclaveModels, McpBridge, MemoryState, runHarness } from "../src/index.ts";
import { FakeCore } from "./fakes.ts";

it("asks core for a check only when the person did", async () => {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.setHeader("content-type", "application/json").end("{}");
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const core = new CoreClient({ sessionUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  try {
    await core.createTask("room", "ada", "lead", undefined, undefined, undefined, true);
    await core.createTask("room", "ada", "lead", undefined, undefined, undefined, false);
    expect(bodies.map((b) => b.check_answer)).toEqual([true, undefined]);
  } finally {
    server.close();
  }
});

it("the checker only reads, and its nested findings come back as submitted", async () => {
  const checker = agent("checker");
  expect(checker.tools.filter((t) => /\.(\*|create|revise|send|export|exec|python|email_send)$/.test(t))).toEqual([]);

  const source = { type: "object", required: ["server", "quote"], properties: { server: { type: "string" }, quote: { type: "string" } } };
  const core = await new FakeCore().start();
  const state = new MemoryState();
  const models = createConclaveModels("faux");
  const found = {
    claims: [{ n: 2, verdict: "supported", sources: [{ server: "docs", quote: "net leverage to 4.1x" }] }],
  };
  models.faux!.setResponses([fauxAssistantMessage([fauxToolCall("submit_result", found)], { stopReason: "toolUse" })]);
  const task = core.root("checker");
  task.purpose = "verify.message";
  task.purpose_ref = "chk_1";
  task.result_schema = {
    type: "object",
    required: ["claims"],
    properties: {
      claims: {
        type: "array",
        items: {
          type: "object",
          required: ["n", "verdict"],
          properties: {
            n: { type: "integer" },
            verdict: { type: "string", enum: ["supported", "not_supported"] },
            sources: { type: "array", items: source },
          },
        },
      },
    },
  };
  try {
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Check each numbered claim", workflowId: `wf-${task.task_id}` },
      {
        core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
        bridge: new McpBridge({}),
        models,
        leases: state,
        parks: state,
        steps: state,
        steers: state,
        harnessDir: mkdtempSync(join(tmpdir(), "conclave-check-")),
      },
    );
    expect(out).toMatchObject({ kind: "done", result: found });
  } finally {
    await core.stop();
  }
});
