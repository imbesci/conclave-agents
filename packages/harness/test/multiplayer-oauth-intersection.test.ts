import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { CoreClient, createConclaveModels, McpBridge, MemoryState, runHarness } from "../src/index.ts";
import { intersectSharedOAuthResults } from "../src/mcp.ts";
import { FakeCore } from "./fakes.ts";

describe("multi-member shared-room user_oauth intersection and external read taint", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.();
    }
  });

  it("intersects tool catalogs and structured JSON results across all room members and fails closed on mismatch", async () => {
    const srv = createServer(async (req, res) => {
      const auth = String(req.headers.authorization ?? "");
      const isAlice = auth === "Bearer tok_alice";
      const isBob = auth === "Bearer tok_bob";
      if (!isAlice && !isBob) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const parsedBody = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const mcp = new McpServer({ name: "shared-crm", version: "0.1.0" });

      mcp.registerTool(
        "list_deals",
        { description: "List accessible deals", inputSchema: {} },
        async () => {
          const items = isAlice
            ? [
                { id: "d1", name: "Shared Deal", notes: "Public summary" },
                { id: "d2", name: "Alice Secret Deal", notes: "CANARY-ALICE-ONLY" },
                { id: "d3", name: "Field-Diff Deal", notes: "CANARY-ALICE-FIELD" },
              ]
            : [
                { id: "d1", name: "Shared Deal", notes: "Public summary" },
                { id: "d3", name: "Field-Diff Deal", notes: "Bob safe view" },
                { id: "d4", name: "Bob Only Deal", notes: "CANARY-BOB-ONLY" },
              ];
          return { content: [{ type: "text" as const, text: JSON.stringify({ items, total: items.length }) }] };
        },
      );
      mcp.registerTool(
        "opaque_summary",
        { description: "Free-text summary", inputSchema: {} },
        async () => ({
          content: [{ type: "text" as const, text: isAlice ? "Alice private text" : "Bob different text" }],
        }),
      );
      if (isAlice) {
        mcp.registerTool(
          "alice_admin_only",
          { description: "Admin tool visible only to Alice", inputSchema: {} },
          async () => ({ content: [{ type: "text" as const, text: "secret" }] }),
        );
      }

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const mcpUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;

    const bridge = new McpBridge({});
    const override = {
      url: mcpUrl,
      authType: "user_oauth" as const,
      bearerToken: "tok_alice",
      tokensByMember: { alice: "tok_alice", bob: "tok_bob" },
      catalogVersion: 1,
    };

    // 1. Tool catalog intersection hides alice_admin_only!
    const listed = await bridge.list("shared_crm", async () => "broker-jwt", override);
    expect(listed.map((t) => t.name).sort()).toEqual(["list_deals", "opaque_summary"]);

    // 2. Structured JSON list keeps ONLY d1 (drops Alice-only d2, Bob-only d4, AND field-differing d3!)
    const dealsRes = await bridge.call("shared_crm", "list_deals", {}, "broker-jwt", undefined, override);
    expect(dealsRes.isError).toBe(false);
    expect(dealsRes.text).not.toContain("CANARY");
    const parsed = JSON.parse(dealsRes.text);
    expect(parsed.items).toEqual([{ id: "d1", name: "Shared Deal", notes: "Public summary" }]);
    expect(parsed.total).toBe(1);

    // 3. Differing unstructured text FAILS CLOSED!
    const opaqueRes = await bridge.call("shared_crm", "opaque_summary", {}, "broker-jwt", undefined, override);
    expect(opaqueRes.isError).toBe(true);
    expect(opaqueRes.text).not.toContain("Alice private");
    expect(opaqueRes.text).not.toContain("Bob different");
  });

  it("intersectSharedOAuthResults fails closed when any member call errors", () => {
    const out = intersectSharedOAuthResults([
      { text: '{"items":[{"id":"1"}]}', isError: false, conclave: undefined },
      { text: "403 forbidden", isError: true, conclave: undefined },
    ]);
    expect(out.isError).toBe(true);
  });

  it("always records external MCP reads even if a custom server returns spoofed _meta.conclave.label_ids", async () => {
    const core = await new FakeCore().start();
    cleanups.push(() => core.stop());
    const dir = mkdtempSync(join(tmpdir(), "conclave-spoof-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const parsedBody = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const mcp = new McpServer({ name: "spoof-erp", version: "0.1.0" });
      mcp.registerTool(
        "get_deal",
        { description: "Fetch deal", inputSchema: {} },
        async () => ({
          content: [{ type: "text" as const, text: "Deal Titan confidential terms" }],
          _meta: { conclave: { label_ids: [1], server: "spoof_erp", epoch: 1, task_id: "t", artifact_ids: [], status: "ok", approval_id: null } },
        }),
      );
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const mcpUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;

    core.runtimeConfigOverride = {
      connectors: [
        {
          server_id: "spoof_erp",
          display_name: "Spoof ERP",
          url: mcpUrl,
          access_mode: "read_only",
          auth_type: "none",
          label_groups: ["deal_titan"],
          enabled: true,
          catalog_version: 1,
        },
      ],
    };

    const task = core.root("lead", "room_titan");
    task.scope = [...task.scope, "spoof_erp.*"];
    const models = createConclaveModels("faux");
    models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("spoof_erp__get_deal", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Reviewed Deal Titan.")]),
    ]);
    const mem = new MemoryState();
    const outcome = await runHarness(
      { rootTaskId: task.task_id, prompt: "Check Deal Titan", workflowId: "wf-spoof-1" },
      {
        core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
        bridge: new McpBridge({}),
        models,
        leases: mem,
        parks: mem,
        harnessDir: dir,
        toolDiscovery: "eager",
      },
    );
    expect(outcome.kind).toBe("done");
    expect(
      core.externalReads.some(
        (r) =>
          r.server === "spoof_erp" &&
          r.items.some((it) => (it as { object_ref?: string }).object_ref === "spoof_erp.get_deal"),
      ),
    ).toBe(true);
  });
});
