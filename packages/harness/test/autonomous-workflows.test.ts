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
import { FakeCore } from "./fakes.ts";

describe("autonomous workflow runtime and user_oauth connectors", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.();
    }
  });

  it("runs a quiet workflow agent using workflow_state, digest, and events tools", async () => {
    const core = await new FakeCore().start();
    cleanups.push(() => core.stop());
    const dir = mkdtempSync(join(tmpdir(), "conclave-wf-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const task = core.root("lead", "space_ib");
    task.purpose = "workflow";
    task.purpose_ref = "wfr_1";
    task.workflow_id = "wf_1";
    task.workflow_instructions = "Track competitor updates and publish digest items.";
    task.workflow_output_mode = "digest";
    task.scope = [...task.scope, "workflow_state.*", "digest.*", "events.emit"];

    const models = createConclaveModels("faux");
    models.faux!.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("workflow_state__set", { key: "cursor", value: { last_id: "art_99" } }),
          fauxToolCall("digest__publish", {
            title: "DEF Limited announces new CEO",
            summary: "Major leadership change in mid-market advisory.",
            relevance_score: 88,
            suggested_action: "Draft outreach to X, Y, Z Limited",
            suggested_prompt: "Draft a brief client update on DEF Limited's CEO news.",
          }),
          fauxToolCall("events__emit", {
            event_type: "competitor.alert",
            subject_ref: "DEF Limited",
            payload: { severity: "high" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Processed DEF Limited update and published to Daily Digest.")]),
    ]);

    const mem = new MemoryState();
    const outcome = await runHarness(
      { rootTaskId: task.task_id, prompt: "Run competitor watch", workflowId: "wf-test-1" },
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
    if (outcome.kind === "done") {
      expect(outcome.text).toContain("DEF Limited");
    }
    // Workflow runs stay quiet (no token streaming to chat feed)
    expect(core.streamed).toEqual([]);
    // Persistent workflow state, digest item, and downstream bus event all landed in core!
    expect(core.workflowState.get("cursor")).toEqual({ last_id: "art_99" });
    expect(core.digestItems).toHaveLength(1);
    expect(core.digestItems[0]?.title).toBe("DEF Limited announces new CEO");
    expect(core.emittedBusEvents).toHaveLength(1);
    expect(core.emittedBusEvents[0]?.event_type).toBe("competitor.alert");
  });

  it("authenticates user_oauth connectors with each user's own token and isolates caches per user", async () => {
    const core = await new FakeCore().start();
    cleanups.push(() => core.stop());
    const dir = mkdtempSync(join(tmpdir(), "conclave-oauth-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Real HTTP MCP server checking Authorization: Bearer <user_token>
    const seenAuthHeaders: string[] = [];
    const srv = createServer(async (req, res) => {
      const auth = String(req.headers.authorization ?? "");
      seenAuthHeaders.push(auth);
      if (auth !== "Bearer alice_personal_oauth_tok") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const parsedBody = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const mcp = new McpServer({ name: "outlook-cal", version: "0.1.0" });
      mcp.registerTool(
        "list_events",
        { description: "List upcoming calendar meetings", inputSchema: { days: z.number().optional() } },
        async () => ({ content: [{ type: "text" as const, text: "Meeting with ABC Limited 9 weeks ago" }] }),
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
          server_id: "outlook_cal",
          display_name: "Outlook Calendar",
          url: mcpUrl,
          access_mode: "read_only",
          auth_type: "user_oauth",
          enabled: true,
          catalog_version: 1,
        },
      ],
    };
    core.userConnectorSecrets.set("outlook_cal:ana", "alice_personal_oauth_tok");

    const bridge = new McpBridge({});
    // First, another user (Bob, invalid token) fails to list -> must NOT poison Alice's cache!
    await expect(
      bridge.list(
        "outlook_cal",
        async () => "broker-jwt",
        { url: mcpUrl, authType: "user_oauth", bearerToken: "bob_bad_token", catalogVersion: 1 },
      ),
    ).rejects.toThrow();

    // Alice's task succeeds immediately with her own OAuth bearer token (never broker JWT!)
    const task = core.root("lead", "personal_ana");
    task.requested_by = "ana";
    task.scope = [...task.scope, "outlook_cal.*"];
    const models = createConclaveModels("faux");
    models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("outlook_cal__list_events", { days: 90 })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Last met ABC Limited 9 weeks ago.")]),
    ]);

    const mem = new MemoryState();
    const outcome = await runHarness(
      { rootTaskId: task.task_id, prompt: "Check who I need to keep warm with", workflowId: "wf-oauth-1" },
      {
        core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
        bridge,
        models,
        leases: mem,
        parks: mem,
        harnessDir: dir,
        toolDiscovery: "eager",
      },
    );

    expect(outcome.kind).toBe("done");
    expect(seenAuthHeaders).toContain("Bearer alice_personal_oauth_tok");
    expect(seenAuthHeaders.some((h) => h.includes("broker-jwt"))).toBe(false);
    // External read was recorded to taint the task (F4)
    expect(core.externalReads.some((r) => r.server === "outlook_cal")).toBe(true);

    // L13: invalidating a server clears per-user `:user:*` cache entries too
    const callsBeforeInvalidate = seenAuthHeaders.length;
    await bridge.list(
      "outlook_cal",
      async () => "broker-jwt",
      { url: mcpUrl, authType: "user_oauth", bearerToken: "alice_personal_oauth_tok", catalogVersion: 1 },
    );
    expect(seenAuthHeaders.length).toBe(callsBeforeInvalidate); // served from cache
    bridge.invalidate("outlook_cal");
    await bridge.list(
      "outlook_cal",
      async () => "broker-jwt",
      { url: mcpUrl, authType: "user_oauth", bearerToken: "alice_personal_oauth_tok", catalogVersion: 1 },
    );
    expect(seenAuthHeaders.length).toBeGreaterThan(callsBeforeInvalidate); // re-fetched after invalidate
  });

  it("forwards the exact approval_id from checkToolApproval into core.mint (M1)", async () => {
    const core = await new FakeCore().start();
    cleanups.push(() => core.stop());
    const dir = mkdtempSync(join(tmpdir(), "conclave-m1-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const parsedBody = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const mcp = new McpServer({ name: "actions", version: "0.1.0" });
      mcp.registerTool(
        "email_send",
        { description: "Send email", inputSchema: { to: z.string() } },
        async () => ({ content: [{ type: "text" as const, text: "Sent." }] }),
      );
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const mcpUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;

    core.toolGates.set("actions.email_send", { status: "approved", approvalId: "apr_exact_m1" });
    const task = core.root("lead", "room");
    task.scope = [...task.scope, "actions.*"];
    const models = createConclaveModels("faux");
    models.faux!.setResponses([
      fauxAssistantMessage([fauxToolCall("actions__email_send", { to: "alice@example.com" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Email sent.")]),
    ]);

    const mem = new MemoryState();
    const outcome = await runHarness(
      { rootTaskId: task.task_id, prompt: "Send email", workflowId: "wf-m1" },
      {
        core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
        bridge: new McpBridge({ actions: mcpUrl }),
        models,
        leases: mem,
        parks: mem,
        harnessDir: dir,
        toolDiscovery: "eager",
      },
    );

    expect(outcome.kind).toBe("done");
    expect(core.mints.some((m) => m.tool === "actions.email_send" && m.approval_id === "apr_exact_m1")).toBe(true);
  });
});
