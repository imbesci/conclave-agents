import { type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { summarizeHistory } from "../../src/compaction/history.ts";

describe("compaction parallel chunk summarization and specialist fallback", () => {
  const makeModel = (id: string): Model<Api> => ({
    id,
    name: id,
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 20_000,
    maxTokens: 4096,
  });

  const makeReply = (model: Model<Api>, text: string): AssistantMessage => ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });

  it("summarizes >2 chunks in parallel on fast model and runs final reduce on primary model, falling back on failure", async () => {
    const fast = makeModel("fast-model");
    const primary = makeModel("lead-model");
    let inflight = 0;
    let maxInflight = 0;
    const calls: { modelId: string; phase: "map" | "reduce" }[] = [];

    const bigMsgs = [
      { role: "user", content: "A".repeat(25_000) },
      { role: "assistant", content: "B".repeat(25_000) },
      { role: "user", content: "C".repeat(25_000) },
    ];

    const summary = await summarizeHistory(bigMsgs, {
      model: fast,
      fallbackModel: primary,
      reduceModel: primary,
      now: Date.now(),
      models: {
        completeSimple: async (model, ctx) => {
          const prompt = JSON.stringify(ctx.messages);
          const isReduce = prompt.includes("<partial_checkpoint");
          calls.push({ modelId: model.id, phase: isReduce ? "reduce" : "map" });
          inflight += 1;
          maxInflight = Math.max(maxInflight, inflight);
          await new Promise((r) => setTimeout(r, 25));
          inflight -= 1;
          return makeReply(model, isReduce ? "MERGED_CHECKPOINT" : `PART_${calls.length}`);
        },
      },
    });
    expect(summary).toBe("MERGED_CHECKPOINT");
    expect(maxInflight).toBeGreaterThan(1);
    const mapCalls = calls.filter((c) => c.phase === "map");
    const reduceCalls = calls.filter((c) => c.phase === "reduce");
    expect(mapCalls.length).toBeGreaterThan(2);
    expect(mapCalls.every((c) => c.modelId === "fast-model")).toBe(true);
    expect(reduceCalls).toEqual([{ modelId: "lead-model", phase: "reduce" }]);

    const fallbackCalls: string[] = [];
    const fallbackOut = await summarizeHistory([{ role: "user", content: "short transcript" }], {
      model: fast,
      fallbackModel: primary,
      now: Date.now(),
      models: {
        completeSimple: async (model) => {
          fallbackCalls.push(model.id);
          if (model.id === "fast-model") throw new Error("specialist overloaded");
          return makeReply(model, "FALLBACK_SUMMARY");
        },
      },
    });
    expect(fallbackOut).toBe("FALLBACK_SUMMARY");
    expect(fallbackCalls).toEqual(["fast-model", "lead-model"]);
  });

  it("aborts sibling parallel compaction workers immediately when one chunk fails", async () => {
    const fast = makeModel("fast-model");
    const bigMsgs = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: String.fromCharCode(65 + i).repeat(22_000),
    }));

    let started = 0;
    let abortedSiblings = 0;
    await expect(
      summarizeHistory(bigMsgs, {
        model: fast,
        now: Date.now(),
        maxConcurrency: 3,
        models: {
          completeSimple: async (model, _ctx, opts) => {
            const myIdx = ++started;
            if (myIdx === 1) {
              await new Promise((r) => setTimeout(r, 15));
              throw new Error("chunk 1 boom");
            }
            return new Promise<AssistantMessage>((resolve, reject) => {
              const onAbort = () => {
                abortedSiblings += 1;
                reject(new Error("aborted"));
              };
              if (opts?.signal?.aborted) {
                onAbort();
                return;
              }
              opts?.signal?.addEventListener("abort", onAbort, { once: true });
              setTimeout(() => resolve(makeReply(model, `PART_${myIdx}`)), 5_000).unref();
            });
          },
        },
      }),
    ).rejects.toThrow("chunk 1 boom");

    expect(abortedSiblings).toBeGreaterThanOrEqual(2);
    expect(started).toBeLessThan(6);
  });
});
