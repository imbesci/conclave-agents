/** Approvals decided in Slack or Teams, and answered questions: core queues a wake, and the run that was waiting hears
 * about it once. */
import type { Client } from "@temporalio/client";
import { describe, expect, it } from "vitest";
import { type CoreClient, MemoryState } from "@conclave/harness";

import { wakeAnswered, wakeOnce } from "../../api/src/launcher.ts";

function world(status: Record<string, string>) {
  const queue = Object.keys(status);
  const done: string[] = [];
  const signals: [string, unknown][] = [];
  const core = {
    claimApprovalWakes: async () => [...queue],
    approvalWakeDone: async (id: string) => {
      done.push(id);
      queue.splice(queue.indexOf(id), 1);
    },
    claimQuestionWakes: async () =>
      queue.map((id) => ({ question_id: id, task_id: "t_1", call_id: "17:abc", workflow_id: "wf_9" })),
    questionWakeDone: async (id: string) => {
      done.push(id);
      queue.splice(queue.indexOf(id), 1);
    },
    getApproval: async (id: string) => ({ approval_id: id, status: status[id] }),
  } as unknown as CoreClient;
  let away = false;
  const temporal = {
    workflow: {
      getHandle: (wf: string) => ({
        signal: async (_s: unknown, decision: unknown) => {
          if (away) throw new Error("temporal is away");
          signals.push([wf, decision]);
        },
      }),
    },
  } as unknown as Client;
  return { core, temporal, done, signals, setAway: (v: boolean) => (away = v) };
}

describe("wakes", () => {
  it("tells the waiting run what core recorded, and only then confirms", async () => {
    const w = world({ apr_1: "approved", apr_2: "declined", apr_3: "pending" });
    const parks = new MemoryState();
    await parks.record("apr_1", "wf_1", "pi_1");
    await parks.record("apr_3", "wf_3", "pi_3");
    w.setAway(true);
    expect(await wakeOnce(w.core, w.temporal, parks)).toBe(0);
    expect(w.done).toEqual([]);
    w.setAway(false);
    expect(await wakeOnce(w.core, w.temporal, parks)).toBe(1);
    expect(w.signals).toEqual([["wf_1", { approvalId: "apr_1", piTaskId: "pi_1", status: "approved" }]]);
    // Also where a run that is at work finds it, once however often it was tried.
    expect(await parks.wakes("wf_1")).toEqual([{ kind: "approval", key: "apr_1", piTaskId: "pi_1", status: "approved" }]);
    expect(await parks.wakes("wf_3")).toEqual([]);
    // Nobody is waiting on apr_2 yet and apr_3 isn't decided: both stay queued.
    expect(w.done).toEqual(["apr_1"]);
    await parks.record("apr_2", "wf_2", "pi_2");
    expect(await wakeOnce(w.core, w.temporal, parks)).toBe(1);
    expect(w.done).toEqual(["apr_1", "apr_2"]);
  });

  it("tells the run whose question was answered once Temporal is back, by the call that asked", async () => {
    const w = world({ qst_1: "" });
    const parks = new MemoryState();
    w.setAway(true);
    expect(await wakeAnswered(w.core, w.temporal, parks)).toBe(0);
    expect(w.done).toEqual([]);
    w.setAway(false);
    expect(await wakeAnswered(w.core, w.temporal, parks)).toBe(1);
    expect(w.signals).toEqual([["wf_9", { questionId: "qst_1", piTaskId: "17" }]]);
    expect(await parks.wakes("wf_9")).toEqual([{ kind: "question", key: "qst_1", piTaskId: "17", status: "settled" }]);
    expect(w.done).toEqual(["qst_1"]);
  });
});
