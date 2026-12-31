import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { z } from "zod";
import { CoreClient, createConclaveModels, McpBridge, MemoryState, type RunDeps } from "../../src/index.ts";
import { FakeCore } from "../fakes/core.ts";
import { FakeMcp } from "../fakes/mcp.ts";

export let core: FakeCore;

export let store1: FakeMcp;

export let actions: FakeMcp;

export let sandbox: FakeMcp;

export let approved = false;

beforeAll(async () => {
  core = await new FakeCore().start();
  store1 = await new FakeMcp("store1", {
    search: {
      schema: { query: z.string(), limit: z.number().optional() },
      impl: ({ query }) => ({
        text: JSON.stringify({
          items: [{ id: "exp-northwind", title: "Northwind exposure", label_id: 7 }],
        }),
        meta:
          query === "with files" ? { label_ids: [7, 9], artifact_ids: ["art_partial"] } : { label_ids: [7] },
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

export function deps(models = createConclaveModels("faux")): RunDeps & { state: MemoryState } {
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

export function setApproved(value: boolean) {
  approved = value;
}
