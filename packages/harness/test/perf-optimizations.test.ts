import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createModels, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { summarizeHistory } from "../src/compaction.ts";
import {
  clearProjectedTokenCache,
  CoreClient,
  isProviderAuthError,
  McpBridge,
  MemoryState,
  reorderSystemSectionsForCache,
  runHarness,
  splitSystemPromptCacheBlocks,
  StreamCoalescer,
  type ConclaveModels,
  type StreamEvent,
} from "../src/index.ts";
import { FakeCore } from "./fakes.ts";

describe("MCP bridge stateless JSON-RPC fast path and fallback", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  it("calls built-in stateless MCP server in 1 POST (no initialize or GET SSE) and handles both JSON and SSE responses", async () => {
    const seen: { method: string; rpcMethod?: string; accept?: string; proto?: string }[] = [];
    let respondAsSse = false;

    const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? JSON.parse(raw) : undefined;
      seen.push({
        method: req.method ?? "",
        rpcMethod: parsed?.method,
        accept: String(req.headers.accept ?? ""),
        proto: String(req.headers["mcp-protocol-version"] ?? ""),
      });

      if (req.headers.authorization !== "Bearer tok_valid") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      const rpcRes = {
        jsonrpc: "2.0",
        id: parsed?.id ?? 1,
        result: {
          content: [{ type: "text", text: JSON.stringify({ items: [{ id: parsed?.params?.arguments?.query }] }) }],
          isError: false,
          _meta: {
            conclave: {
              label_ids: [42],
              server: "store1",
              epoch: 1,
              task_id: "t_1",
              artifact_ids: [],
              status: "ok",
              approval_id: null,
            },
          },
        },
      };

      if (respondAsSse) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${JSON.stringify(rpcRes)}\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(rpcRes));
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;

    const bridge = new McpBridge({ store1: url });
    const res1 = await bridge.call("store1", "search", { query: "alpha" }, "tok_valid");
    expect(res1.isError).toBe(false);
    expect(JSON.parse(res1.text)).toEqual({ items: [{ id: "alpha" }] });
    expect(res1.conclave?.label_ids).toEqual([42]);
    // Exactly 1 HTTP POST for tools/call — no initialize, no notifications/initialized, no GET /mcp!
    expect(seen).toEqual([
      {
        method: "POST",
        rpcMethod: "tools/call",
        accept: "application/json, text/event-stream",
        proto: "2025-03-26",
      },
    ]);

    // SSE response body also works in 1 POST!
    respondAsSse = true;
    const res2 = await bridge.call("store1", "search", { query: "beta" }, "tok_valid");
    expect(JSON.parse(res2.text)).toEqual({ items: [{ id: "beta" }] });
    expect(seen).toHaveLength(2);

    // 401 auth failure throws immediately without falling back to SDK!
    await expect(bridge.call("store1", "search", { query: "gamma" }, "tok_bad")).rejects.toThrow(/401/);
    expect(seen).toHaveLength(3);
  });

  it("transparently falls back to SDK StreamableHTTPClientTransport when server requires Mcp-Session-Id and caches fallback", async () => {
    const rpcMethods: string[] = [];
    const sessions = new Map<string, { server: McpServer; transport: StreamableHTTPServerTransport }>();
    let seq = 0;

    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? JSON.parse(raw) : undefined;
      if (parsed?.method) rpcMethods.push(parsed.method);

      const sid = req.headers["mcp-session-id"] as string | undefined;
      if (sid && sessions.has(sid)) {
        await sessions.get(sid)!.transport.handleRequest(req, res, parsed);
        return;
      }
      if (parsed?.method === "initialize") {
        const mcp = new McpServer({ name: "stateful-store1", version: "1.0.0" });
        mcp.registerTool(
          "search",
          { description: "search", inputSchema: { query: z.string() } },
          async ({ query }) => ({ content: [{ type: "text" as const, text: `stateful:${query}` }] }),
        );
        const newSid = `sess-${++seq}`;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => newSid,
          enableJsonResponse: true,
        });
        sessions.set(newSid, { server: mcp, transport });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, parsed);
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed?.id ?? null, error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required" } }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(async () => {
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => undefined);
        await s.server.close().catch(() => undefined);
      }
      await new Promise<void>((r) => srv.close(() => r()));
    });
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;

    const bridge = new McpBridge({ store1: url });
    const out1 = await bridge.call("store1", "search", { query: "one" }, "tok_1");
    expect(out1.text).toBe("stateful:one");
    expect(rpcMethods[0]).toBe("tools/call"); // fast path attempted once
    expect(rpcMethods).toContain("initialize"); // transparent fallback succeeded

    // Second call skips the failed stateless probe and goes straight to initialize!
    const beforeSecond = rpcMethods.length;
    const out2 = await bridge.call("store1", "search", { query: "two" }, "tok_1");
    expect(out2.text).toBe("stateful:two");
    expect(rpcMethods[beforeSecond]).toBe("initialize");
  });

  it("never falls back on 2xx responses (unparseable body, JSON-RPC -32000 session-like error, or missing result)", async () => {
    let mode: "garbage" | "rpc_session_err" | "no_result" = "garbage";
    let requests = 0;

    const srv = createServer(async (req, res) => {
      requests += 1;
      for await (const _ of req) {
        // drain
      }
      if (mode === "garbage") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("not-json-at-all");
        return;
      }
      if (mode === "rpc_session_err") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32000, message: "session protocol initialize failed after side effect" },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1 }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;
    const bridge = new McpBridge({ store1: url });

    // 2xx unparseable body throws and NEVER re-executes via SDK fallback!
    await expect(bridge.call("store1", "search", { query: "a" }, "tok")).rejects.toThrow(/unparseable/i);
    expect(requests).toBe(1);

    // 2xx JSON-RPC -32000 with session/protocol wording throws and NEVER re-executes via SDK fallback!
    mode = "rpc_session_err";
    await expect(bridge.call("store1", "search", { query: "b" }, "tok")).rejects.toThrow(/MCP error -32000/);
    expect(requests).toBe(2);

    // 2xx missing result throws and NEVER re-executes via SDK fallback!
    mode = "no_result";
    await expect(bridge.call("store1", "search", { query: "c" }, "tok")).rejects.toThrow(/without result/i);
    expect(requests).toBe(3);
  });

  it("expires sessionRequired cache after TTL so a transient 400 does not permanently disable the fast path", async () => {
    let failStateless = true;
    const rpcMethods: string[] = [];
    const sessions = new Map<string, { server: McpServer; transport: StreamableHTTPServerTransport }>();
    let seq = 0;

    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? JSON.parse(raw) : undefined;
      if (parsed?.method) rpcMethods.push(parsed.method);

      const sid = req.headers["mcp-session-id"] as string | undefined;
      if (sid && sessions.has(sid)) {
        await sessions.get(sid)!.transport.handleRequest(req, res, parsed);
        return;
      }
      if (!failStateless && parsed?.method === "tools/call") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id ?? 1,
            result: { content: [{ type: "text", text: "stateless-recovered" }], isError: false },
          }),
        );
        return;
      }
      if (parsed?.method === "initialize") {
        const mcp = new McpServer({ name: "transient-store1", version: "1.0.0" });
        mcp.registerTool(
          "search",
          { description: "search", inputSchema: { query: z.string() } },
          async () => ({ content: [{ type: "text" as const, text: "stateful-fallback" }] }),
        );
        const newSid = `sess-${++seq}`;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => newSid,
          enableJsonResponse: true,
        });
        sessions.set(newSid, { server: mcp, transport });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, parsed);
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "transient 400" }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(async () => {
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => undefined);
        await s.server.close().catch(() => undefined);
      }
      await new Promise<void>((r) => srv.close(() => r()));
    });
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;

    const bridge = new McpBridge({ store1: url }, { sessionRequiredTtlMs: 40 });
    const r1 = await bridge.call("store1", "search", { query: "1" }, "tok");
    expect(r1.text).toBe("stateful-fallback");

    // Transient 400 clears; wait past TTL -> stateless fast path resumes in 1 POST!
    failStateless = false;
    await new Promise((r) => setTimeout(r, 60));
    const before = rpcMethods.length;
    const r2 = await bridge.call("store1", "search", { query: "2" }, "tok");
    expect(r2.text).toBe("stateless-recovered");
    expect(rpcMethods.slice(before)).toEqual(["tools/call"]);
  });
});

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

    // While POST #1 is still in flight, flood 25 rapid token updates + 10 writing updates!
    let acc = "Hello";
    for (let i = 1; i <= 25; i++) {
      const piece = ` w${i}`;
      acc += piece;
      void coalescer.enqueue("t_1", { kind: "token", seq: i + 1, text: acc, delta: piece });
    }
    for (let i = 1; i <= 10; i++) {
      void coalescer.enqueue("t_1", { kind: "writing", seq: 100 + i, tool: "sandbox.python", lines: i, chars: i * 10 });
    }
    // Activity arrives -> cancels queued writing frames ahead of it!
    void coalescer.enqueue("t_1", { kind: "activity", step_id: "s1", tool: "sandbox.python", status: "running" });

    releaseFirst();
    await coalescer.drain();

    // Only 3 POSTs total instead of 37: initial token, 1 coalesced token, and activity (writing dropped)!
    expect(sent.map((s) => s.event.kind)).toEqual(["token", "token", "activity"]);
    expect(sent[0]!.event.delta).toBe("Hello");
    expect(sent[1]!.event.text).toBe(acc);
    expect(sent[1]!.event.delta).toBe(acc.slice("Hello".length));

    // Verify cancelEphemeral() before final delivery preserves lossless delta from last dispatched text.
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
    // Enqueue identical finalText while idle -> prepareForDispatch skips it synchronously without awaiting!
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

    // Per-event promise resolves right after its own send (before later queued events finish).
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
    const pA = c3.enqueue("t_per", { kind: "activity", step_id: "s1", tool: "docs.search", status: "done" }).then(() => {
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

    // POST #1 is slow and in-flight.
    void coalescer.enqueue("t_seq", { kind: "token", seq: 1, text: "Init", delta: "Init" });
    await firstStarted;

    // Interleaved token#10, thinking#11, token#12 arrive while POST #1 is still in flight.
    void coalescer.enqueue("t_seq", { kind: "token", seq: 10, text: "Init A", delta: " A" });
    void coalescer.enqueue("t_seq", { kind: "thinking", seq: 11, thinking: "Reasoning step", delta: "Reasoning step" });
    void coalescer.enqueue("t_seq", { kind: "token", seq: 12, text: "Init AB", delta: "B" });

    releaseFirst();
    await coalescer.drain();

    // Dispatched frames MUST have strictly increasing seq (1 -> 11 -> 12) so core's `seq <= draft.seq` gate drops nothing!
    expect(dispatched.map((e) => [e.kind, e.seq])).toEqual([
      ["token", 1],
      ["thinking", 11],
      ["token", 12],
    ]);
    // Reconstruct client state from deltas + reset flags to verify 100% lossless delivery.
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

    // Verify reset: true coalescing stays lossless and monotonic too.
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

describe("prompt-cache prefix ordering, cache block splitting, and background thinking defaults", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  it("places static guidelines/instructions BEFORE volatile Space/Requested by/files/pins/history and defaults checker/extractor/watcher to low thinking", async () => {
    const core = await new FakeCore().start();
    cleanups.push(() => core.stop());
    const harnessDir = mkdtempSync(join(tmpdir(), "conclave-prefix-"));
    cleanups.push(() => rmSync(harnessDir, { recursive: true, force: true }));

    core.roomFiles = [{ artifact_id: "art_1", name: "report.pdf", kind: "pdf", page_count: 5 }];
    core.memories = [{ memory_id: "mem_1", title: "Pin", body: "Important note", created_by: "ana" }];
    core.historyTurns = [
      { message_id: "m1", role: "user", author: "ana", author_name: "Ana", text: "Earlier question", created_at: "2026-01-01T00:00:00Z" },
    ];
    core.runtimeConfigOverride = {
      system_prompts: { lead: "STATIC_HOUSE_LEAD_RULES" },
    };

    const faux = fauxProvider({
      provider: "test-cache",
      models: [{ id: "m1", reasoning: true }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const conclaveModels: ConclaveModels = {
      models,
      model: { provider: "test-cache", modelId: "m1" },
      specialistModel: { provider: "test-cache", modelId: "m1" },
      faux,
      liveSwitchable: false,
    };

    const captured: { systemText: string; reasoning?: string; cacheRetention?: string }[] = [];
    faux.setResponses(
      Array.from({ length: 10 }, () => ((ctx: { messages: any[] }, opts: any) => {
        const sysMsg = ctx.messages.find((m) => m.role === "system");
        const sections = sysMsg?.sections ?? {};
        const systemText = Object.values(sections).filter(Boolean).join("\n\n");
        captured.push({ systemText, reasoning: opts?.reasoning, cacheRetention: opts?.cacheRetention });
        return fauxAssistantMessage([fauxText("OK")]);
      }) as never),
    );

    const state = new MemoryState();
    const d = {
      core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
      bridge: new McpBridge({}),
      models: conclaveModels,
      leases: state,
      parks: state,
      steps: state,
      steers: state,
      harnessDir,
    };

    // 1. Lead chat run: verify prompt ordering + cacheRetention="long" + medium thinking.
    const leadTask = core.root("lead", "space-alpha");
    await runHarness({ rootTaskId: leadTask.task_id, prompt: "Hi", workflowId: "wf-prefix-1" }, d);
    const leadSys = captured[0]!.systemText;
    const idxRole = leadSys.indexOf("Your role: lead.");
    const idxGuide = leadSys.indexOf("<workspace_guidelines>");
    const idxHouse = leadSys.indexOf("STATIC_HOUSE_LEAD_RULES");
    const idxSpace = leadSys.indexOf("Space: space-alpha. Requested by: ana.");
    const idxFiles = leadSys.indexOf("<uploaded_room_files>");
    const idxPins = leadSys.indexOf("<pinned_room_context>");
    const idxHistory = leadSys.indexOf("<conversation_history>");
    expect(idxRole).toBeGreaterThanOrEqual(0);
    expect(idxGuide).toBeGreaterThan(idxRole);
    expect(idxHouse).toBeGreaterThan(idxGuide);
    expect(idxSpace).toBeGreaterThan(idxHouse);
    expect(idxFiles).toBeGreaterThan(idxSpace);
    expect(idxPins).toBeGreaterThan(idxFiles);
    expect(idxHistory).toBeGreaterThan(idxPins);
    expect(captured[0]!.reasoning).toBe("medium");
    expect(captured[0]!.cacheRetention).toBe("long");

    // 2. Background mechanical roles (checker, extractor, watcher) default to "low" thinking and "short" cacheRetention.
    for (const role of ["checker", "extractor", "watcher"] as const) {
      const t = core.root(role, "space-alpha");
      t.purpose = "verify";
      t.result_schema = { type: "object", properties: { ok: { type: "boolean" } } };
      faux.setResponses([
        ((ctx: { messages: any[] }, opts: any) => {
          const sysMsg = ctx.messages.find((m) => m.role === "system");
          captured.push({ systemText: JSON.stringify(sysMsg), reasoning: opts?.reasoning, cacheRetention: opts?.cacheRetention });
          return fauxAssistantMessage([fauxText('{"ok":true}')]);
        }) as never,
      ]);
      await runHarness({ rootTaskId: t.task_id, prompt: "Check", workflowId: `wf-${role}` }, d);
      expect(captured.at(-1)!.reasoning).toBe("low");
      expect(captured.at(-1)!.cacheRetention).toBe("short");
    }

    // 3. runtimeConfig can override background role thinking levels, and PI_CACHE_RETENTION overrides cacheRetention.
    core.runtimeConfigOverride = { checker_thinking_level: "off" };
    d.core.clearCache();
    const prevCacheRetention = process.env.PI_CACHE_RETENTION;
    process.env.PI_CACHE_RETENTION = "long";
    try {
      const tOverride = core.root("checker", "space-alpha");
      tOverride.purpose = "verify";
      tOverride.result_schema = { type: "object", properties: { ok: { type: "boolean" } } };
      faux.setResponses([
        ((_ctx: unknown, opts: any) => {
          captured.push({ systemText: "", reasoning: opts?.reasoning, cacheRetention: opts?.cacheRetention });
          return fauxAssistantMessage([fauxText('{"ok":true}')]);
        }) as never,
      ]);
      await runHarness({ rootTaskId: tOverride.task_id, prompt: "Check", workflowId: "wf-checker-off" }, d);
      expect(captured.at(-1)!.reasoning).toBeUndefined(); // "off" omits reasoning option
      expect(captured.at(-1)!.cacheRetention).toBe("long");
    } finally {
      if (prevCacheRetention === undefined) delete process.env.PI_CACHE_RETENTION;
      else process.env.PI_CACHE_RETENTION = prevCacheRetention;
    }
  });

  it("splitSystemPromptCacheBlocks splits Bedrock and Anthropic system blocks at <conclave-room-context>", () => {
    const combined =
      "<conclave-context>\nYour role: lead.\n</conclave-context>\n\n<instructions>\nHouse rules\n</instructions>\n\n<conclave-room-context>\nSpace: sp_1. Requested by: ana.\n</conclave-room-context>";

    const bedrockIn = {
      modelId: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      system: [{ text: combined }, { cachePoint: { type: "default", ttl: "1h" } }],
    };
    const bedrockOut = splitSystemPromptCacheBlocks(bedrockIn) as { system: any[] };
    expect(bedrockOut.system).toEqual([
      { text: "<conclave-context>\nYour role: lead.\n</conclave-context>\n\n<instructions>\nHouse rules\n</instructions>" },
      { cachePoint: { type: "default", ttl: "1h" } },
      { text: "<conclave-room-context>\nSpace: sp_1. Requested by: ana.\n</conclave-room-context>" },
      { cachePoint: { type: "default", ttl: "1h" } },
    ]);

    const anthropicIn = {
      model: "claude-sonnet-4-5",
      system: [{ type: "text", text: combined, cache_control: { type: "ephemeral", ttl: "1h" } }],
    };
    const anthropicOut = splitSystemPromptCacheBlocks(anthropicIn) as { system: any[] };
    expect(anthropicOut.system).toEqual([
      {
        type: "text",
        text: "<conclave-context>\nYour role: lead.\n</conclave-context>\n\n<instructions>\nHouse rules\n</instructions>",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
      {
        type: "text",
        text: "<conclave-room-context>\nSpace: sp_1. Requested by: ana.\n</conclave-room-context>",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ]);

    // reorderSystemSectionsForCache puts instructions ahead of conclave-room-context
    const reordered = reorderSystemSectionsForCache([
      {
        role: "system",
        content: "",
        sections: {
          "conclave-context": "STATIC",
          "conclave-room-context": "VOLATILE",
          instructions: "HOUSE",
        },
        timestamp: 0,
      } as any,
    ]);
    expect(reordered.changed).toBe(true);
    expect(Object.keys((reordered.messages[0] as any).sections)).toEqual([
      "conclave-context",
      "instructions",
      "conclave-room-context",
    ]);
  });
});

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
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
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

    // Fallback: if specialist model throws, falls back transparently to primary model!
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

    // Sibling in-flight workers were aborted immediately and queued chunks never even started!
    expect(abortedSiblings).toBeGreaterThanOrEqual(2);
    expect(started).toBeLessThan(6);
  });
});

describe("CoreClient short TTL caches and projected token cache", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    clearProjectedTokenCache();
    while (cleanups.length) await cleanups.pop()?.();
  });

  it("caches runtimeConfig (with maxAgeMs=0 bypass) and getInternalProviderSecret", async () => {
    let cfgHits = 0;
    let secHits = 0;
    const srv = createServer((req, res) => {
      if (req.url === "/v1/config/runtime") {
        cfgHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model_provider: "bedrock", lead_model: `m-${cfgHits}` }));
        return;
      }
      if (req.url === "/v1/internal/provider-secrets/openrouter") {
        secHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ configured: true, api_key: `sk-${secHits}` }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    const client = new CoreClient({ sessionUrl: url, brokerUrl: url });
    // Concurrent calls coalesce via singleflight + subsequent call hits 5s cache.
    const [r1, r2] = await Promise.all([client.runtimeConfig(), client.runtimeConfig()]);
    const r3 = await client.runtimeConfig();
    expect(cfgHits).toBe(1);
    expect([r1?.lead_model, r2?.lead_model, r3?.lead_model]).toEqual(["m-1", "m-1", "m-1"]);

    // maxAgeMs=0 forces fresh fetch.
    const r4 = await client.runtimeConfig(5_000, 0);
    expect(cfgHits).toBe(2);
    expect(r4?.lead_model).toBe("m-2");

    // Provider secret caches for 30s and coalesces concurrent calls.
    const [s1, s2] = await Promise.all([
      client.getInternalProviderSecret("openrouter"),
      client.getInternalProviderSecret("openrouter"),
    ]);
    const s3 = await client.getInternalProviderSecret("openrouter");
    expect(secHits).toBe(1);
    expect([s1.api_key, s2.api_key, s3.api_key]).toEqual(["sk-1", "sk-1", "sk-1"]);

    // invalidateProviderSecret immediately evicts cached key so rotation takes effect without waiting 30s.
    client.invalidateProviderSecret("openrouter");
    const s4 = await client.getInternalProviderSecret("openrouter");
    expect(secHits).toBe(2);
    expect(s4.api_key).toBe("sk-2");
  });

  it("isolates per-caller timeouts on singleflight runtimeConfig and getInternalProviderSecret fetches", async () => {
    let cfgHits = 0;
    let secHits = 0;
    const srv = createServer((req, res) => {
      if (req.url === "/v1/config/runtime") {
        cfgHits += 1;
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model_provider: "bedrock", lead_model: `slow-cfg-${cfgHits}` }));
        }, 160);
        return;
      }
      if (req.url === "/v1/internal/provider-secrets/openrouter") {
        secHits += 1;
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ configured: true, api_key: `sk-slow-${secHits}` }));
        }, 160);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    const client = new CoreClient({ sessionUrl: url, brokerUrl: url });

    // A 50ms caller timing out MUST NOT abort a concurrent 5s caller sharing the same singleflight fetch!
    const [fastCfg, slowCfg] = await Promise.allSettled([
      client.runtimeConfig(50),
      client.runtimeConfig(5_000),
    ]);
    expect(fastCfg.status).toBe("rejected");
    expect(slowCfg.status).toBe("fulfilled");
    if (slowCfg.status === "fulfilled") {
      expect(slowCfg.value?.lead_model).toBe("slow-cfg-1");
    }
    expect(cfgHits).toBe(1);

    const [fastSec, slowSec] = await Promise.allSettled([
      client.getInternalProviderSecret("openrouter", 50),
      client.getInternalProviderSecret("openrouter", 5_000),
    ]);
    expect(fastSec.status).toBe("rejected");
    expect(slowSec.status).toBe("fulfilled");
    if (slowSec.status === "fulfilled") {
      expect(slowSec.value.api_key).toBe("sk-slow-1");
    }
    expect(secHits).toBe(1);
  });

  it("detects provider 401/403 auth errors and invalidates cached OpenRouter secret on 401 model_error", async () => {
    expect(isProviderAuthError("401 No auth credentials found")).toBe(true);
    expect(isProviderAuthError("403 Forbidden")).toBe(true);
    expect(isProviderAuthError("HTTP 401 Unauthorized")).toBe(true);
    expect(isProviderAuthError({ status: 401, message: "bad key" })).toBe(true);
    expect(isProviderAuthError(new Error("OpenRouter error: 403 revoked"))).toBe(true);
    expect(isProviderAuthError("429 Too Many Requests")).toBe(false);
    expect(isProviderAuthError("402 Insufficient credits")).toBe(false);
    expect(isProviderAuthError("500 Internal Server Error")).toBe(false);

    const core = await new FakeCore().start();
    cleanups.push(() => core.stop());
    const harnessDir = mkdtempSync(join(tmpdir(), "conclave-or-auth-"));
    cleanups.push(() => rmSync(harnessDir, { recursive: true, force: true }));

    core.providerSecrets.set("openrouter", "sk-old-rotated");
    core.runtimeConfigOverride = {
      model_provider: "openrouter",
      lead_model: "anthropic/claude-sonnet-4.5",
      enabled_models: [{ provider: "openrouter", id: "anthropic/claude-sonnet-4.5", name: "Sonnet", note: "" }],
      model_pools: {
        openrouter: [{ id: "anthropic/claude-sonnet-4.5", name: "Sonnet", note: "" }],
        bedrock: [],
      },
    };
    const coreClient = new CoreClient({ sessionUrl: core.url, brokerUrl: core.url });

    // Seed secret cache with the old key.
    expect((await coreClient.getInternalProviderSecret("openrouter")).api_key).toBe("sk-old-rotated");
    // Rotate secret in core while worker still holds the 30s cached value.
    core.providerSecrets.set("openrouter", "sk-new-rotated");
    expect((await coreClient.getInternalProviderSecret("openrouter")).api_key).toBe("sk-old-rotated");

    // Simulate an OpenRouter 401 model_error in runHarness (with liveSwitchable=true so key hydration runs).
    const faux = fauxProvider({
      provider: "openrouter",
      models: [{ id: "anthropic/claude-sonnet-4.5", reasoning: false }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      (() => ({
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "openrouter",
        model: "anthropic/claude-sonnet-4.5",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "error",
        errorMessage: "401 No auth credentials found",
        timestamp: Date.now(),
      })) as never,
    ]);
    const state = new MemoryState();
    const task = core.root("lead", "space-or");
    let hydratedKey: string | undefined;
    const outcome = await runHarness(
      { rootTaskId: task.task_id, prompt: "Hi", workflowId: "wf-or-401" },
      {
        core: coreClient,
        bridge: new McpBridge({}),
        models: {
          models,
          model: { provider: "openrouter", modelId: "anthropic/claude-sonnet-4.5" },
          specialistModel: { provider: "openrouter", modelId: "anthropic/claude-sonnet-4.5" },
          faux,
          liveSwitchable: true,
          setOpenRouterKey: async (k) => {
            hydratedKey = k;
          },
          ensureOpenRouterModel: (id) => models.getModel("openrouter", id),
        },
        leases: state,
        parks: state,
        steps: state,
        steers: state,
        harnessDir,
      },
    );
    expect(hydratedKey).toBe("sk-old-rotated");
    expect(outcome).toMatchObject({
      kind: "failed",
      reason: expect.stringContaining("refused the saved key"),
    });
    // Cache was immediately invalidated on the 401 so the very next lookup gets the rotated key!
    expect((await coreClient.getInternalProviderSecret("openrouter")).api_key).toBe("sk-new-rotated");
  });

  it("caches projected K8s token file within 5s TTL", () => {
    const dir = mkdtempSync(join(tmpdir(), "conclave-proj-tok-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const tokFile = join(dir, "token");
    writeFileSync(tokFile, "jwt-v1\n");

    const prevAuth = process.env.CONCLAVE_SERVICE_AUTH;
    const prevPath = process.env.CONCLAVE_PROJECTED_TOKEN;
    process.env.CONCLAVE_SERVICE_AUTH = "k8s";
    process.env.CONCLAVE_PROJECTED_TOKEN = tokFile;
    clearProjectedTokenCache();
    try {
      const client = new CoreClient({ sessionUrl: "http://127.0.0.1:1", brokerUrl: "http://127.0.0.1:1" });
      expect(client.headers().authorization).toBe("Bearer jwt-v1");
      writeFileSync(tokFile, "jwt-v2-changed\n");
      // Within 5s TTL, returns cached token without re-reading disk.
      expect(client.headers().authorization).toBe("Bearer jwt-v1");
      clearProjectedTokenCache();
      expect(client.headers().authorization).toBe("Bearer jwt-v2-changed");
    } finally {
      if (prevAuth === undefined) delete process.env.CONCLAVE_SERVICE_AUTH;
      else process.env.CONCLAVE_SERVICE_AUTH = prevAuth;
      if (prevPath === undefined) delete process.env.CONCLAVE_PROJECTED_TOKEN;
      else process.env.CONCLAVE_PROJECTED_TOKEN = prevPath;
    }
  });
});
