/** Which of the work that core has open is passed on to Temporal, and what happens when Temporal is away. */
import type { Client } from "@temporalio/client";
import { expect, it, vi } from "vitest";

import type { CoreClient, SupervisedWork } from "@conclave/harness";
import { type Seen, superviseOnce } from "../src/supervisor.ts";

function setup() {
  let open: SupervisedWork[] = [];
  const start = vi.fn(async (_type: unknown, _opts: { workflowId: string }) => ({}));
  const signalWithStart = vi.fn(async (_type: unknown, _opts: { workflowId: string }) => ({}));
  const signal = vi.fn(async () => undefined);
  const temporal = { workflow: { start, signalWithStart, getHandle: () => ({ signal }) } } as unknown as Client;
  const core = { supervised: async () => open } as unknown as CoreClient;
  return { core, temporal, start, signalWithStart, signal, set: (work: SupervisedWork[]) => (open = work), seen: new Map() as Seen };
}

it("starts what is new, wakes what moved on, and otherwise looks again only once a minute", async () => {
  const t = setup();
  t.set([{ kind: "calculator", id: "c1", rev: "pending:0" }, { kind: "grid", id: "g1", rev: "" }]);
  await superviseOnce(t.core, t.temporal, t.seen, 0);
  expect(t.signalWithStart.mock.calls.map((c) => c[1].workflowId)).toEqual(["conclave-calc-promo-c1"]);
  expect(t.start.mock.calls.map((c) => c[1].workflowId)).toEqual(["conclave-job-grid-g1"]);

  await superviseOnce(t.core, t.temporal, t.seen, 2_000);
  expect(t.signalWithStart).toHaveBeenCalledTimes(1);
  expect(t.start).toHaveBeenCalledTimes(1);

  t.set([{ kind: "calculator", id: "c1", rev: "pending:1" }, { kind: "grid", id: "g1", rev: "" }]);
  await superviseOnce(t.core, t.temporal, t.seen, 4_000);
  expect(t.signalWithStart).toHaveBeenCalledTimes(2);

  await superviseOnce(t.core, t.temporal, t.seen, 64_000);
  expect(t.start.mock.calls.slice(1).map((c) => c[1].workflowId).sort()).toEqual(["conclave-calc-promo-c1", "conclave-job-grid-g1"]);

  t.set([]);
  await superviseOnce(t.core, t.temporal, t.seen, 66_000);
  expect(t.signal).toHaveBeenCalledTimes(1); // the approval hears that it is over; a job finds out by itself
  expect(t.seen.size).toBe(0);
});

it("tries again in the next round what Temporal didn't take, without holding up the rest", async () => {
  const t = setup();
  const lines: string[] = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  t.set([{ kind: "check", id: "a", rev: "" }, { kind: "check", id: "b", rev: "" }]);
  t.start.mockRejectedValueOnce(new Error("Temporal is away"));
  await superviseOnce(t.core, t.temporal, t.seen, 0);
  expect([...t.seen.keys()]).toEqual(["check:b"]);
  await superviseOnce(t.core, t.temporal, t.seen, 2_000);
  expect([...t.seen.keys()].sort()).toEqual(["check:a", "check:b"]);
  const events = lines
    .flatMap((l) => l.split("\n"))
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as { event?: string });
  expect(events.filter((e) => e.event === "supervisor.workflow_unreachable")).toHaveLength(1);
  stderr.mockRestore();
});
