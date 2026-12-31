import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { McpBridge } from "../../src/index.ts";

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
          content: [
            { type: "text", text: JSON.stringify({ items: [{ id: parsed?.params?.arguments?.query }] }) },
          ],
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
    expect(seen).toEqual([
      {
        method: "POST",
        rpcMethod: "tools/call",
        accept: "application/json, text/event-stream",
        proto: "2025-03-26",
      },
    ]);

    respondAsSse = true;
    const res2 = await bridge.call("store1", "search", { query: "beta" }, "tok_valid");
    expect(JSON.parse(res2.text)).toEqual({ items: [{ id: "beta" }] });
    expect(seen).toHaveLength(2);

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
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed?.id ?? null,
          error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required" },
        }),
      );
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
    expect(rpcMethods[0]).toBe("tools/call");
    expect(rpcMethods).toContain("initialize");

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

    await expect(bridge.call("store1", "search", { query: "a" }, "tok")).rejects.toThrow(/unparseable/i);
    expect(requests).toBe(1);

    mode = "rpc_session_err";
    await expect(bridge.call("store1", "search", { query: "b" }, "tok")).rejects.toThrow(/MCP error -32000/);
    expect(requests).toBe(2);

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

    failStateless = false;
    await new Promise((r) => setTimeout(r, 60));
    const before = rpcMethods.length;
    const r2 = await bridge.call("store1", "search", { query: "2" }, "tok");
    expect(r2.text).toBe("stateless-recovered");
    expect(rpcMethods.slice(before)).toEqual(["tools/call"]);
  });
});
