/** What a run does when something around it breaks: storage, a data server, the worker itself, a very long history. */
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { partSize, splitTranscript, summarizeHistory, transcriptOf } from "../src/compaction.ts";
import {
  CoreClient,
  createConclaveModels,
  McpBridge,
  MemoryState,
  type RunDeps,
  runHarness,
  RunInterrupted,
  ServerUnavailable,
} from "../src/index.ts";
import { FakeCore, FakeMcp } from "./fakes.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let core: FakeCore;
let store1: FakeMcp;
let toolMs = 0;

beforeAll(async () => {
  core = await new FakeCore().start();
  store1 = await new FakeMcp("store1", {
    search: {
      schema: { query: z.string() },
      impl: async () => {
        await sleep(toolMs);
        return { text: JSON.stringify({ items: [{ id: "exp-1", title: "Northwind exposure" }] }) };
      },
    },
  }).start();
});
afterAll(() => {
  core?.stop();
  store1?.stop();
});

function deps(over: Partial<RunDeps> = {}): RunDeps {
  const state = new MemoryState();
  return {
    core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
    bridge: new McpBridge({ store1: store1.url }),
    models: createConclaveModels("faux"),
    leases: state,
    parks: state,
    steps: state,
    steers: state,
    harnessDir: mkdtempSync(join(tmpdir(), "conclave-recovery-")),
    ...over,
  };
}

const input = (id: string) => ({ rootTaskId: id, prompt: "What is our exposure?", workflowId: `wf-${id}` });

describe("a run whose surroundings break", () => {
  it("gives its lease back when the storage can't be opened, so the next try gets in", async () => {
    const d = deps();
    const task = core.root("researcher");
    d.models.faux!.setResponses([fauxAssistantMessage([fauxText("All fine now.")])]);
    const broken = { ...d, openStorage: async () => Promise.reject(new Error("EIO: i/o error")) };
    await expect(runHarness(input(task.task_id), broken)).rejects.toThrow(/EIO/);
    expect(await runHarness(input(task.task_id), d)).toMatchObject({ kind: "done", text: "All fine now." });
  });

  it("does not start without a data server that is down for a moment", async () => {
    const task = core.root("researcher");
    const d = deps({ bridge: new McpBridge({ store1: "http://127.0.0.1:9/mcp" }) });
    let asked = 0;
    d.models.faux!.setResponses([
      () => {
        asked++;
        return fauxAssistantMessage([fauxText("I found nothing.")]);
      },
    ]);
    await expect(runHarness(input(task.task_id), d)).rejects.toThrow(ServerUnavailable);
    expect(asked).toBe(0);
  });

  it("after waiting, starts an interactive run without an unreachable data server and tells the model", async () => {
    const task = core.root("researcher");
    const d = deps({
      bridge: new McpBridge({ store1: store1.url, docs: "http://127.0.0.1:9/mcp" }),
      allowPartialServers: true,
    });
    let seenSystem = "";
    d.models.faux!.setResponses([
      (ctx) => {
        seenSystem = JSON.stringify(ctx.messages.filter((m) => m.role === "system"));
        return fauxAssistantMessage([fauxText("Answered with warehouse data; docs could not be reached.")]);
      },
    ]);
    const out = await runHarness(input(task.task_id), d);
    expect(out).toMatchObject({ kind: "done", text: "Answered with warehouse data; docs could not be reached." });
    expect(seenSystem).toContain("docs");
    expect(seenSystem).toContain("could not be reached");
  });

  it("still fails a background run or broker outage even on the final retry", async () => {
    const bg = core.root("researcher");
    bg.purpose = "monitor";
    const bgDeps = deps({
      bridge: new McpBridge({ store1: store1.url, docs: "http://127.0.0.1:9/mcp" }),
      allowPartialServers: true,
    });
    await expect(runHarness(input(bg.task_id), bgDeps)).rejects.toThrow(ServerUnavailable);

    const chat = core.root("researcher");
    const brokerDown = deps({ allowPartialServers: true });
    core.failNext.set("POST task-tokens", { status: 503, times: 99 });
    await expect(runHarness(input(chat.task_id), brokerDown)).rejects.toThrow(/broker could not be reached/);
    core.failNext.clear();
  });

  it("does not start without its tools while the token service is restarting, but leaves out what it may not use", async () => {
    const task = core.root("researcher");
    const d = deps();
    d.models.faux!.setResponses([fauxAssistantMessage([fauxText("Answered without the warehouse.")])]);
    core.failNext.set("POST task-tokens", { status: 503, times: 1 });
    await expect(runHarness(input(task.task_id), d)).rejects.toThrow(/could not be reached/);
    core.failNext.set("POST task-tokens", { status: 403, times: 99, detail: { reason: "store1 is disabled by platform policy" } });
    expect(await runHarness(input(task.task_id), d)).toMatchObject({ kind: "done" });
    core.failNext.clear();
  });

  it.each(["the model is thinking", "a tool is running"])(
    "lets go quickly when its worker stops while %s, and another worker finishes it",
    async (moment) => {
      const task = core.root("researcher");
      const stop = new AbortController();
      const d = deps({ interrupted: stop.signal });
      let calls = 0;
      let reached: () => void = () => {};
      const busy = new Promise<void>((r) => (reached = r));
      const byTool = moment === "a tool is running";
      toolMs = byTool ? 15_000 : 0;
      d.models.faux!.setResponses([
        async () => {
          calls++;
          reached();
          if (byTool) return fauxAssistantMessage([fauxToolCall("store1__search", { query: "x" })], { stopReason: "toolUse" });
          await sleep(15_000);
          return fauxAssistantMessage([fauxText("too late")]);
        },
      ]);
      const first = runHarness(input(task.task_id), d);
      const outcome = expect(first).rejects.toThrow(RunInterrupted);
      await busy;
      await sleep(500);
      const at = Date.now();
      stop.abort();
      await outcome;
      expect(Date.now() - at).toBeLessThan(8_000);
      toolMs = 0;

      const again = createConclaveModels("faux");
      const answer = async () => {
        calls++;
        return fauxAssistantMessage([fauxText("The answer is 42.")]);
      };
      again.faux!.setResponses([answer, answer]);
      const next = () => runHarness(input(task.task_id), { ...d, models: again, interrupted: undefined });
      let out = await next();
      if (out.kind === "asleep") {
        // Pi waits a moment before it repeats a model call that was cut off; the workflow does the same.
        await sleep(Math.max(0, out.wakeAt! - Date.now()));
        out = await next();
      }
      expect(out).toMatchObject({ kind: "done", text: "The answer is 42." });
      expect(calls).toBeGreaterThan(1);
    },
    60_000,
  );
});

describe("shortening a long history", () => {
  const model = createConclaveModels("faux").models.getModels()[0]!;

  it("reads every part, however long the history or one tool result is", async () => {
    const figures = Array.from({ length: 60 }, (_, i) => `Figure ${i}: leverage ${i}.25x (store1:exp-${i})`);
    const filler = "Nothing to see in this line of the table.\n".repeat(150);
    const messages = figures.map((f, i) => ({ role: "toolResult", toolName: "store1__query", content: [{ type: "text", text: `${filler}${i}\n${f}` }] }));
    const seen: string[] = [];
    const used: string[] = [];
    const summary = await summarizeHistory(messages, {
      model: { ...model, contextWindow: 50_000 },
      now: 1,
      models: {
        completeSimple: async (_m: unknown, ctx: any) => {
          const text = ctx.messages[1].content[0].text as string;
          seen.push(text);
          // Stand-in for a careful model: carries over the checkpoint and adds the figures of this part.
          const found = [...new Set(text.match(/Figure \d+: leverage \S+ \(\S+\)/g) ?? [])];
          return { ...fauxAssistantMessage([fauxText(found.join("\n"))]), provider: "faux", model: "m" };
        },
      } as never,
      onUsage: async (key) => void used.push(key),
    });
    for (const f of figures) expect(summary).toContain(f);
    expect(seen.length).toBeGreaterThan(5);
    expect(used.length).toBe(seen.length);
    for (const s of seen) expect(s.length).toBeLessThan(60_000);
  });

  it("keeps the figures of a real run, and counts what the summary cost", async () => {
    const systems: string[] = [];
    let searches = 0;
    let summaries = 0;
    const openrouter = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks).toString();
      const compacting = body.includes("context compaction assistant");
      const say = (delta: unknown, finish: string) => {
        const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "lab/m" };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: compacting ? { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } : { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: 1, total_tokens: Math.ceil(body.length / 4) + 1 } })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      };
      if (compacting) {
        summaries++;
        const found = [...new Set(body.match(/FIGURE-\d+/g) ?? [])];
        return say({ role: "assistant", content: `Checkpoint ${found.join(" ")}` }, "stop");
      }
      if (searches < 8) {
        const call = { index: 0, id: `call_${++searches}`, type: "function", function: { name: "store1__search", arguments: `{"query":"${searches}"}` } };
        return say({ role: "assistant", tool_calls: [call] }, "tool_calls");
      }
      systems.push(body);
      return say({ role: "assistant", content: "Done." }, "stop");
    });
    await new Promise<void>((r) => openrouter.listen(0, "127.0.0.1", r));
    const before = { base: process.env.OPENROUTER_BASE_URL, key: process.env.OPENROUTER_API_KEY };
    process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${(openrouter.address() as AddressInfo).port}/api/v1`;
    process.env.OPENROUTER_API_KEY = "test";
    core.runtimeConfigOverride = { model_provider: "openrouter", lead_model: "lab/m" };
    const warehouse = await new FakeMcp("store1", {
      search: {
        schema: { query: z.string() },
        // The figure is at the very end of a long result.
        impl: ({ query }) => ({ text: `${"a row of the table that says little\n".repeat(1_300)}FIGURE-${query}` }),
      },
    }).start();
    try {
      const task = core.root("researcher");
      const out = await runHarness(
        input(task.task_id),
        deps({ models: createConclaveModels("scripted"), bridge: new McpBridge({ store1: warehouse.url }) }),
      );
      expect(out).toMatchObject({ kind: "done", text: "Done." });
      expect(summaries).toBeGreaterThan(0);
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) expect(systems.at(-1)).toContain(`FIGURE-${n}`);
      const usage = (out as { usage: { output_tokens: number } }).usage;
      expect(usage.output_tokens).toBe(9 + 10 * summaries);
    } finally {
      openrouter.close();
      warehouse.stop();
      core.runtimeConfigOverride = {};
      for (const [k, v] of [["OPENROUTER_BASE_URL", before.base], ["OPENROUTER_API_KEY", before.key]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 60_000);

  it("gives no summary rather than one that was cut off", async () => {
    const cut = { ...fauxAssistantMessage([fauxText("half a check")], { stopReason: "length" }), provider: "faux", model: "m" };
    const out = await summarizeHistory([{ role: "user", content: "hello" }], {
      model,
      now: 1,
      models: { completeSimple: async () => cut } as never,
    });
    expect(out).toBeUndefined();
  });

  it("splits without losing a character", () => {
    const text = transcriptOf([{ role: "user", content: "a line of text\n".repeat(9_000) }, { role: "user", content: "x".repeat(70_000) }]);
    const parts = splitTranscript(text, partSize(1));
    expect(parts.join("")).toBe(text);
    expect(Math.max(...parts.map((p) => p.length))).toBeLessThanOrEqual(20_000);
  });
});
