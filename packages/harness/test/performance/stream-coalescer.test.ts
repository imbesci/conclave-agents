import { describe, expect, it } from "vitest";
import { StreamCoalescer, type StreamEvent } from "../../src/index.ts";

describe("StreamCoalescer", () => {
  it("coalesces rapid in-flight token/thinking deltas losslessly, drops superseded writing before activity, and cancels pending deltas on completion", async () => {
    const sent: { taskId: string; event: StreamEvent }[] = [];
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markFirstStarted = r;
    });

    const coalescer = new StreamCoalescer(async (taskId, event) => {
      sent.push({ taskId, event });
      if (sent.length === 1) {
        markFirstStarted();
        await new Promise<void>((res) => {
          releaseFirst = res;
        });
      }
    });

    void coalescer.enqueue("t_1", { kind: "token", seq: 1, text: "Hello", delta: "Hello" });
    await firstStarted;

    let acc = "Hello";
    for (let i = 1; i <= 25; i++) {
      const piece = ` w${i}`;
      acc += piece;
      void coalescer.enqueue("t_1", { kind: "token", seq: i + 1, text: acc, delta: piece });
    }
    for (let i = 1; i <= 10; i++) {
      void coalescer.enqueue("t_1", {
        kind: "writing",
        seq: 100 + i,
        tool: "sandbox.python",
        lines: i,
        chars: i * 10,
      });
    }
    void coalescer.enqueue("t_1", {
      kind: "activity",
      step_id: "s1",
      tool: "sandbox.python",
      status: "running",
    });

    releaseFirst();
    await coalescer.drain();

    expect(sent.map((s) => s.event.kind)).toEqual(["token", "token", "activity"]);
    expect(sent[0]!.event.delta).toBe("Hello");
    expect(sent[1]!.event.text).toBe(acc);
    expect(sent[1]!.event.delta).toBe(acc.slice("Hello".length));

    let releaseSecond!: () => void;
    let markSecondStarted!: () => void;
    const secondStarted = new Promise<void>((r) => {
      markSecondStarted = r;
    });
    const sent2: StreamEvent[] = [];
    const c2 = new StreamCoalescer(async (_id, ev) => {
      sent2.push(ev);
      if (sent2.length === 1) {
        markSecondStarted();
        await new Promise<void>((res) => {
          releaseSecond = res;
        });
      }
    });
    void c2.enqueue("t_2", { kind: "token", seq: 1, text: "Alpha", delta: "Alpha" });
    await secondStarted;
    void c2.enqueue("t_2", { kind: "token", seq: 2, text: "Alpha Beta", delta: " Beta" });
    c2.cancelEphemeral("t_2");
    void c2.enqueue("t_2", { kind: "token", seq: 3, text: "Alpha Beta Gamma", delta: "Alpha Beta Gamma" });
    releaseSecond();
    await c2.drain();
    expect(sent2).toHaveLength(2);
    expect(sent2[0]!.delta).toBe("Alpha");
    expect(sent2[1]!.delta).toBe(" Beta Gamma");
    expect(sent2[1]!.text).toBe("Alpha Beta Gamma");
  });

  it("drain() resolves in bounded microtask ticks on duplicate idle token, and enqueue() resolves per-event", async () => {
    const sent: StreamEvent[] = [];
    const c = new StreamCoalescer(async (_id, ev) => {
      sent.push(ev);
    });
    await c.enqueue("t_dup", { kind: "token", seq: 1, text: "Final answer", delta: "Final answer" });
    await c.drain();
    const dupDone = c.enqueue("t_dup", { kind: "token", seq: 2, text: "Final answer", delta: "" });
    let drained = false;
    const drainPromise = c.drain().then(() => {
      drained = true;
    });
    for (let tick = 0; tick < 10 && !drained; tick++) {
      await Promise.resolve();
    }
    expect(drained).toBe(true);
    await dupDone;
    await drainPromise;
    expect(sent).toHaveLength(1);

    const order: string[] = [];
    let releaseB!: () => void;
    const c3 = new StreamCoalescer(async (_id, ev) => {
      order.push(`send:${ev.kind}`);
      if (ev.kind === "clear") {
        await new Promise<void>((r) => {
          releaseB = r;
        });
      }
    });
    const pA = c3
      .enqueue("t_per", { kind: "activity", step_id: "s1", tool: "docs.search", status: "done" })
      .then(() => {
        order.push("resolved:activity");
      });
    const pB = c3.enqueue("t_per", { kind: "clear" }).then(() => {
      order.push("resolved:clear");
    });
    await pA;
    expect(order).toContain("resolved:activity");
    expect(order).not.toContain("resolved:clear");
    releaseB();
    await pB;
    expect(order[order.length - 1]).toBe("resolved:clear");
  });

  it("maintains strictly monotonic seq when coalescing interleaved token#10, thinking#11, token#12 behind a slow in-flight POST (including reset)", async () => {
    const dispatched: StreamEvent[] = [];
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markFirstStarted = r;
    });

    const coalescer = new StreamCoalescer(async (_taskId, event) => {
      dispatched.push(event);
      if (dispatched.length === 1) {
        markFirstStarted();
        await new Promise<void>((res) => {
          releaseFirst = res;
        });
      }
    });

    void coalescer.enqueue("t_seq", { kind: "token", seq: 1, text: "Init", delta: "Init" });
    await firstStarted;

    void coalescer.enqueue("t_seq", { kind: "token", seq: 10, text: "Init A", delta: " A" });
    void coalescer.enqueue("t_seq", {
      kind: "thinking",
      seq: 11,
      thinking: "Reasoning step",
      delta: "Reasoning step",
    });
    void coalescer.enqueue("t_seq", { kind: "token", seq: 12, text: "Init AB", delta: "B" });

    releaseFirst();
    await coalescer.drain();

    expect(dispatched.map((e) => [e.kind, e.seq])).toEqual([
      ["token", 1],
      ["thinking", 11],
      ["token", 12],
    ]);
    let clientText = "";
    let clientThinking = "";
    let lastSeq = 0;
    for (const ev of dispatched) {
      expect(ev.seq!).toBeGreaterThan(lastSeq);
      lastSeq = ev.seq!;
      if (ev.kind === "token") {
        clientText = ev.reset ? (ev.delta ?? "") : clientText + (ev.delta ?? "");
      } else if (ev.kind === "thinking") {
        clientThinking = ev.reset ? (ev.delta ?? "") : clientThinking + (ev.delta ?? "");
      }
    }
    expect(clientText).toBe("Init AB");
    expect(clientThinking).toBe("Reasoning step");

    const dispatchedReset: StreamEvent[] = [];
    let releaseResetFirst!: () => void;
    let markResetStarted!: () => void;
    const resetStarted = new Promise<void>((r) => {
      markResetStarted = r;
    });
    const cReset = new StreamCoalescer(async (_id, ev) => {
      dispatchedReset.push(ev);
      if (dispatchedReset.length === 1) {
        markResetStarted();
        await new Promise<void>((res) => {
          releaseResetFirst = res;
        });
      }
    });
    void cReset.enqueue("t_r", { kind: "token", seq: 1, text: "Draft 1", delta: "Draft 1" });
    await resetStarted;
    void cReset.enqueue("t_r", { kind: "token", seq: 10, text: "Revised", delta: "Revised", reset: true });
    void cReset.enqueue("t_r", { kind: "thinking", seq: 11, thinking: "Check", delta: "Check" });
    void cReset.enqueue("t_r", { kind: "token", seq: 12, text: "Revised answer", delta: " answer" });
    releaseResetFirst();
    await cReset.drain();

    expect(dispatchedReset.map((e) => [e.kind, e.seq])).toEqual([
      ["token", 1],
      ["thinking", 11],
      ["token", 12],
    ]);
    expect(dispatchedReset[2]).toMatchObject({
      kind: "token",
      seq: 12,
      text: "Revised answer",
      delta: "Revised answer",
      reset: true,
    });
  });
});
