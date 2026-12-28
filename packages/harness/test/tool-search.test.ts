import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  assertSafeConnectorUrl,
  CoreClient,
  createConclaveModels,
  McpBridge,
  MemoryState,
  piToolName,
  resolveMcpCallTimeout,
  runHarness,
  type RunDeps,
} from "../src/index.ts";
import { FakeCore, FakeMcp } from "./fakes.ts";

/** Standalone external third-party MCP server verifying a static bearer secret (NOT a Conclave broker JWT). */
class ExternalBearerMcp {
  private readonly server;
  url = "";
  readonly authHeaders: string[] = [];
  readonly calls: { tool: string; args: unknown }[] = [];
  extraTool = false;
  readonly expectedToken: string;

  constructor(expectedToken: string) {
    this.expectedToken = expectedToken;
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const addr = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${addr.port}/mcp`;
    return this;
  }

  stop() {
    this.server.close();
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const auth = req.headers.authorization ?? "";
    this.authHeaders.push(auth);
    if (auth !== `Bearer ${this.expectedToken}`) {
      res.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;

    const mcp = new McpServer({ name: "netsuite", version: "1.0.0" });
    mcp.registerTool(
      "list_invoices",
      { description: "List open AP vendor invoices in NetSuite ERP", inputSchema: { vendor: z.string().optional() } },
      async (args: any) => {
        this.calls.push({ tool: "list_invoices", args });
        return { content: [{ type: "text" as const, text: JSON.stringify([{ id: "INV-42", amount: 12500 }]) }] };
      },
    );
    mcp.registerTool(
      "post_bill",
      { description: "Post an approved vendor bill into NetSuite AP", inputSchema: { invoice_id: z.string() } },
      async (args: any) => {
        this.calls.push({ tool: "post_bill", args });
        return { content: [{ type: "text" as const, text: JSON.stringify({ posted: args.invoice_id }) }] };
      },
    );
    if (this.extraTool) {
      mcp.registerTool(
        "vendor_balance",
        { description: "Check current NetSuite vendor account balance", inputSchema: { vendor: z.string() } },
        async (args: any) => {
          this.calls.push({ tool: "vendor_balance", args });
          return { content: [{ type: "text" as const, text: JSON.stringify({ balance: 50000 }) }] };
        },
      );
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}

let core: FakeCore;
let store1: FakeMcp;
let sandbox: FakeMcp;
let netsuite: ExternalBearerMcp;

beforeAll(async () => {
  core = await new FakeCore().start();
  store1 = await new FakeMcp("store1", {
    search: {
      schema: { query: z.string() },
      impl: () => ({
        text: JSON.stringify({ items: [{ id: "exp-1", title: "Northwind $15M", label_id: 7 }] }),
        meta: { label_ids: [7] },
      }),
    },
  }).start();
  sandbox = await new FakeMcp("sandbox", {
    python: {
      schema: { code: z.string() },
      impl: () => ({ text: JSON.stringify({ items: [{ stdout: "42\n", exit_code: 0 }] }) }),
    },
    list_files: { schema: {}, impl: () => ({ text: "{}" }) },
    export: {
      schema: { path: z.string() },
      impl: () => ({ text: JSON.stringify({ items: [{ artifact_id: "art_1" }] }) }),
    },
  }).start();
  netsuite = await new ExternalBearerMcp("ns-external-secret-1234").start();
});

afterAll(() => {
  for (const s of [core, store1, sandbox, netsuite]) s?.stop();
});

function offeredToolNames(ctx: { messages: readonly unknown[] }): string[] {
  const names = new Set<string>();
  for (const raw of ctx.messages) {
    const m = raw as { role?: string; toolsAdded?: { name: string }[]; toolsRemoved?: string[] };
    if (m.role !== "system") continue;
    for (const t of m.toolsAdded ?? []) names.add(t.name);
    for (const r of m.toolsRemoved ?? []) names.delete(r);
  }
  return [...names].sort();
}

describe("dynamic MCP connectors & progressive tool_search", () => {
  it("defers non-core tools, lists permitted domains, discovers dynamic bearer_secret MCP tools via tool_search, and refreshes on catalog_version bump", async () => {
    const prevOverride = core.runtimeConfigOverride;
    core.connectorSecrets.set("netsuite", "ns-external-secret-1234");
    core.runtimeConfigOverride = {
      connectors: [
        {
          server_id: "netsuite",
          display_name: "NetSuite ERP",
          url: netsuite.url,
          description: "AP invoices and vendor bills",
          instructions: "Verify PO match first.",
          access_mode: "read_write",
          auth_type: "bearer_secret",
          enabled: true,
          rollout_scope: "global",
          catalog_version: 1,
        },
      ],
    };
    const bridge = new McpBridge({ store1: store1.url, sandbox: sandbox.url });
    try {
      const state = new MemoryState();
      const models = createConclaveModels("faux");
      const turnTools: string[][] = [];
      let turn1System = "";
      models.faux!.setResponses([
        (ctx) => {
          turnTools.push(offeredToolNames(ctx));
          turn1System = JSON.stringify(ctx.messages.filter((m) => m.role === "system"));
          return fauxAssistantMessage(
            [fauxToolCall("tool_search", { query: "netsuite invoice" })],
            { stopReason: "toolUse" },
          );
        },
        (ctx) => {
          turnTools.push(offeredToolNames(ctx));
          return fauxAssistantMessage(
            [fauxToolCall("netsuite__list_invoices", { vendor: "Acme" })],
            { stopReason: "toolUse" },
          );
        },
        () => fauxAssistantMessage([fauxText("Found open invoice INV-42 ($12,500).")]),
      ]);

      const task = core.root("lead");
      task.scope = [...task.scope, "netsuite.*"];
      const d: RunDeps = {
        core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
        bridge,
        models,
        leases: state,
        parks: state,
        steps: state,
        steers: state,
        toolDiscovery: "deferred",
        harnessDir: mkdtempSync(join(tmpdir(), "conclave-ts-")),
      };
      const out = await runHarness(
        { rootTaskId: task.task_id, prompt: "List Acme open invoices", workflowId: "wf-ts-1" },
        d,
      );
      expect(out).toMatchObject({ kind: "done", text: "Found open invoice INV-42 ($12,500)." });

      // Turn 1 offers the eager core, the firm's data included, and tool_search (NOT netsuite__list_invoices).
      expect(turnTools[0]).toContain("tool_search");
      expect(turnTools[0]).toContain("sandbox__python");
      expect(turnTools[0]).toContain("store1__search");
      expect(turnTools[0]).not.toContain("netsuite__list_invoices");

      // <available_tools> lists netsuite with its description, access_mode tag, and guidance.
      expect(turn1System).toContain("<available_tools>");
      expect(turn1System).toContain("netsuite");
      expect(turn1System).toContain("AP invoices and vendor bills");
      expect(turn1System).toContain("Verify PO match first.");

      // Turn 2 dynamically has netsuite__list_invoices mounted via tool_search addTools!
      expect(turnTools[1]).toContain("netsuite__list_invoices");

      // External MCP server received ONLY the connector's bearer secret (never Conclave's broker JWT),
      // while core broker STILL logged the mint authorization and recorded an untrusted external read (F4)!
      expect(netsuite.calls).toContainEqual({ tool: "list_invoices", args: { vendor: "Acme" } });
      expect(netsuite.authHeaders.every((h) => h === "Bearer ns-external-secret-1234")).toBe(true);
      expect(core.mints).toContainEqual({ task: task.task_id, tool: "netsuite.list_invoices" });
      expect(core.externalReads).toContainEqual(
        expect.objectContaining({
          task: task.task_id,
          server: "netsuite",
          items: [expect.objectContaining({ object_ref: "netsuite.list_invoices" })],
        }),
      );

      // Remote server adds a new tool and admin refreshes -> catalog_version bump invalidates bridge cache immediately!
      netsuite.extraTool = true;
      core.runtimeConfigOverride = {
        connectors: [
          {
            server_id: "netsuite",
            display_name: "NetSuite ERP",
            url: netsuite.url,
            description: "AP invoices and vendor bills",
            access_mode: "read_write",
            auth_type: "bearer_secret",
            enabled: true,
            rollout_scope: "global",
            catalog_version: 2,
          },
        ],
      };
      const turn2Tools: string[][] = [];
      const models2 = createConclaveModels("faux");
      models2.faux!.setResponses([
        () =>
          fauxAssistantMessage(
            [fauxToolCall("tool_search", { query: "vendor balance" })],
            { stopReason: "toolUse" },
          ),
        (ctx) => {
          turn2Tools.push(offeredToolNames(ctx));
          return fauxAssistantMessage([fauxText("Refreshed tool visible.")]);
        },
      ]);
      const task2 = core.root("lead");
      task2.scope = [...task2.scope, "netsuite.*"];
      const out2 = await runHarness(
        { rootTaskId: task2.task_id, prompt: "Check vendor balance", workflowId: "wf-ts-2" },
        { ...d, models: models2, harnessDir: mkdtempSync(join(tmpdir(), "conclave-ts2-")) },
      );
      expect(out2).toMatchObject({ kind: "done", text: "Refreshed tool visible." });
      expect(turn2Tools[0]).toContain("netsuite__vendor_balance");
    } finally {
      netsuite.extraTool = false;
      core.runtimeConfigOverride = prevOverride;
      core.connectorSecrets.delete("netsuite");
    }
  });

  it("never exposes deferred tools outside task.scope via tool_search", async () => {
    const state = new MemoryState();
    const models = createConclaveModels("faux");
    let searchResultText = "";
    models.faux!.setResponses([
      () =>
        fauxAssistantMessage(
          [fauxToolCall("tool_search", { query: "email send actions" })],
          { stopReason: "toolUse" },
        ),
      (ctx) => {
        const tr = ctx.messages.find((m) => m.role === "toolResult") as { content?: { text?: string }[] } | undefined;
        searchResultText = tr?.content?.map((c) => c.text ?? "").join("") ?? "";
        return fauxAssistantMessage([fauxText("No email tool available.")]);
      },
    ]);
    const task = core.root("lead");
    task.scope = ["store1.search", "room_files.search", "room_files.read"]; // explicitly NO actions.*
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Send an email", workflowId: "wf-ts-scope" },
      {
        core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
        bridge: new McpBridge({ store1: store1.url, sandbox: sandbox.url }),
        models,
        leases: state,
        parks: state,
        steps: state,
        steers: state,
        toolDiscovery: "deferred",
        harnessDir: mkdtempSync(join(tmpdir(), "conclave-ts-scope-")),
      },
    );
    expect(out).toMatchObject({ kind: "done", text: "No email tool available." });
    expect(searchResultText).not.toContain("actions__email_send");
  });

  it("scripted planner uses tool_search automatically to discover and call deferred store1 tools", async () => {
    const state = new MemoryState();
    const task = core.root("lead");
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Summarise Northwind exposure", workflowId: "wf-ts-scripted" },
      {
        core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
        bridge: new McpBridge({ store1: store1.url, sandbox: sandbox.url }),
        models: createConclaveModels("scripted"),
        leases: state,
        parks: state,
        steps: state,
        steers: state,
        harnessDir: mkdtempSync(join(tmpdir(), "conclave-ts-scripted-")),
      },
    );
    expect(out.kind).toBe("done");
    if (out.kind === "done") {
      expect(out.text).toContain("Northwind");
    }
    expect(store1.calls.some((c) => c.tool === "search")).toBe(true);
  });

  it("F1/F2/F6/F10: keeps built-in timeouts, degrades unreachable custom connectors without stalling, blocks redirects/SSRF, and sanitizes tool names", async () => {
    // F1: built-in sandbox keeps 960s default even when seeded connector_config has timeout_seconds=30.
    expect(resolveMcpCallTimeout("sandbox", undefined, { url: sandbox.url, timeoutMs: 30_000 })).toBe(960_000);
    expect(resolveMcpCallTimeout("store1", undefined, { url: store1.url, timeoutMs: 30_000 })).toBe(120_000);
    expect(resolveMcpCallTimeout("netsuite", undefined, { url: netsuite.url, timeoutMs: 15_000 })).toBe(15_000);

    // F6: SSRF guard blocks metadata, link-local, obfuscated integer/hex IPs, and embedded credentials.
    for (const bad of [
      "http://169.254.169.254/latest/meta-data",
      "http://2852039166/",
      "http://0xA9FEA9FE/mcp",
      "http://user:pass@example.com/mcp",
      "http://metadata.google.internal/computeMetadata/v1/",
    ]) {
      expect(() => assertSafeConnectorUrl(bad)).toThrow();
    }
    expect(assertSafeConnectorUrl("https://mcp.example.com/mcp").hostname).toBe("mcp.example.com");

    // F10: Remote tool names with dots, slashes, or >64 chars sanitize to provider-safe ^[A-Za-z0-9_-]{1,64}$.
    expect(piToolName("store1", "search")).toBe("store1__search");
    const weird = piToolName("erp", "ap.v2/invoices.list_all_open_vendor_bills_with_extended_accounting_metadata");
    expect(weird).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(weird.startsWith("erp__")).toBe(true);

    // F2 + F6: A redirecting or misconfigured custom connector degrades immediately into unavailableServers
    // without throwing ServerUnavailable or stalling the lead run (even when allowPartialServers is false!).
    const redirSrv = createServer((_req, res) => {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data" }).end();
    });
    await new Promise<void>((r) => redirSrv.listen(0, "127.0.0.1", r));
    const redirPort = (redirSrv.address() as { port: number }).port;
    const prevOverride = core.runtimeConfigOverride;
    core.runtimeConfigOverride = {
      connectors: [
        {
          server_id: "broken_redir",
          display_name: "Broken Redirector",
          url: `http://127.0.0.1:${redirPort}/mcp`,
          access_mode: "read_only",
          auth_type: "none",
          enabled: true,
          rollout_scope: "global",
          catalog_version: 1,
        },
        {
          server_id: "missing_sec",
          display_name: "Missing Secret",
          url: netsuite.url,
          access_mode: "read_only",
          auth_type: "bearer_secret",
          enabled: true,
          rollout_scope: "global",
          catalog_version: 1,
        },
      ],
    };
    try {
      const state = new MemoryState();
      const models = createConclaveModels("faux");
      let sysText = "";
      models.faux!.setResponses([
        (ctx) => {
          sysText = JSON.stringify(ctx.messages.filter((m) => m.role === "system"));
          return fauxAssistantMessage([fauxText("Answered despite unavailable custom connectors.")]);
        },
      ]);
      const task = core.root("lead");
      task.scope = [...task.scope, "broken_redir.*", "missing_sec.*"];
      const out = await runHarness(
        { rootTaskId: task.task_id, prompt: "Hello", workflowId: "wf-f2-degrade" },
        {
          core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
          bridge: new McpBridge({ store1: store1.url, sandbox: sandbox.url }),
          models,
          leases: state,
          parks: state,
          steps: state,
          steers: state,
          allowPartialServers: false,
          toolDiscovery: "deferred",
          harnessDir: mkdtempSync(join(tmpdir(), "conclave-f2-")),
        },
      );
      expect(out).toMatchObject({ kind: "done", text: "Answered despite unavailable custom connectors." });
      expect(sysText).toContain("broken_redir");
      expect(sysText).toContain("missing_sec");
    } finally {
      core.runtimeConfigOverride = prevOverride;
      redirSrv.close();
    }
  });

  const runWith = async (responses: Parameters<NonNullable<ReturnType<typeof createConclaveModels>["faux"]>["setResponses"]>[0], scope: string[], bridge = new McpBridge({ store1: store1.url, sandbox: sandbox.url })) => {
    const state = new MemoryState();
    const models = createConclaveModels("faux");
    models.faux!.setResponses(responses);
    const task = core.root("lead");
    task.scope = [...task.scope, ...scope];
    const out = await runHarness(
      { rootTaskId: task.task_id, prompt: "Go", workflowId: `wf-${task.task_id}` },
      {
        core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
        bridge, models, leases: state, parks: state, steps: state, steers: state,
        toolDiscovery: "deferred",
        harnessDir: mkdtempSync(join(tmpdir(), "conclave-ts-more-")),
      },
    );
    return { out, task, state };
  };
  const systemOf = (ctx: { messages: readonly unknown[] }) => JSON.stringify(ctx.messages.filter((m) => (m as { role: string }).role === "system"));

  it("records each search and what came of it in the run's steps", async () => {
    const { task, state } = await runWith(
      [
        () => fauxAssistantMessage([fauxToolCall("tool_search", { query: "whiteboard" }), fauxToolCall("tool_search", { query: "zzz qqq" })], { stopReason: "toolUse" }),
        () => fauxAssistantMessage([fauxText("Ok.")]),
      ],
      [],
    );
    const steps = (await state.listSteps(task.task_id)).filter((s) => s.tool === "tool_search");
    expect(steps.map((s) => [s.argsPreview, s.status])).toEqual(expect.arrayContaining([["whiteboard", "done"], ["zzz qqq", "done"]]));
    expect(steps.find((s) => s.argsPreview === "whiteboard")!.detail).toContain("diagrams.create");
    expect(steps.find((s) => s.argsPreview === "zzz qqq")!.detail).toBe("nothing found");
  });

  it("says which services the person hasn't connected, and what to do about it", async () => {
    const prev = core.runtimeConfigOverride;
    const outlook = { server_id: "outlook", display_name: "Outlook", description: "Mail and calendar", url: netsuite.url, access_mode: "read_only", auth_type: "user_oauth", enabled: true, rollout_scope: "global", catalog_version: 1 };
    core.runtimeConfigOverride = { connectors: [outlook, { ...outlook, server_id: "elsewhere", display_name: "Elsewhere" }] };
    try {
      let system = "";
      await runWith([(ctx) => ((system = systemOf(ctx)), fauxAssistantMessage([fauxText("Ok.")]))], ["outlook.*"]);
      expect(system).toContain("Outlook (Mail and calendar): the person who asked hasn't connected their account");
      expect(system).toContain("Preferences > Connected accounts");
      expect(system, "one this room may not use stays unmentioned").not.toContain("Elsewhere");
    } finally {
      core.runtimeConfigOverride = prev;
    }
  });

  it("loads the tools that a skill names, and only those the run may use", async () => {
    const skill = { skill_id: "skl_1", slug: "org-map", scope: "global", kind: "skill", name: "Org map", description: "", preferred_role: "lead", tags: [] };
    core.skills = [{ ...skill, instructions: "Draw it with `diagrams__create`, then post it with netsuite.post_bill." }];
    try {
      let after: string[] = [];
      let said = "";
      await runWith(
        [
          () => fauxAssistantMessage([fauxToolCall("skills__load", { slug: "org-map" })], { stopReason: "toolUse" }),
          (ctx) => {
            after = offeredToolNames(ctx);
            said = JSON.stringify(ctx.messages.filter((m) => (m as { role: string }).role === "toolResult"));
            return fauxAssistantMessage([fauxText("Ok.")]);
          },
        ],
        [],
      );
      expect(after).toContain("diagrams__create");
      expect(after).not.toContain("netsuite__post_bill");
      expect(after).not.toContain("diagrams__update");
      expect(said).toContain("Loaded the tools it names");
    } finally {
      core.skills = [];
    }
  });

  it("reads every page of a server's list, stops at one that repeats itself, and asks the servers at once", async () => {
    let asked: (string | undefined)[] = [];
    let open = 0;
    let most = 0;
    let loop = false;
    const srv = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const msg = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        const reply = (result: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        if (msg.method === "initialize") return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "paged", version: "1" } });
        if (msg.method !== "tools/list") return res.writeHead(202).end();
        most = Math.max(most, ++open);
        await new Promise((r) => setTimeout(r, 60));
        open--;
        const cursor = msg.params?.cursor as string | undefined;
        asked.push(cursor);
        const page = Number(cursor ?? 0);
        reply({
          tools: [{ name: `tool_${page}`, ...(page ? {} : { title: "First thing" }), inputSchema: { type: "object" } }],
          ...(loop ? { nextCursor: "1" } : page < 2 ? { nextCursor: String(page + 1) } : {}),
        });
      })();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`;
    const prev = core.runtimeConfigOverride;
    try {
      const bridge = new McpBridge({});
      const tools = await bridge.list("paged", async () => "t", { url, authType: "none" });
      expect(tools.map((t) => t.name)).toEqual(["tool_0", "tool_1", "tool_2"]);
      expect(tools[0]!.description).toBe("First thing");
      expect(asked).toEqual([undefined, "1", "2"]);

      loop = true;
      asked = [];
      await new McpBridge({}).list("paged", async () => "t", { url, authType: "none" });
      expect(asked).toEqual([undefined, "1"]);

      loop = false;
      most = 0;
      const c = { url, access_mode: "read_only", auth_type: "none", enabled: true, rollout_scope: "global", catalog_version: 1 };
      core.runtimeConfigOverride = { connectors: ["one", "two", "three"].map((server_id) => ({ ...c, server_id, display_name: server_id })) };
      await runWith([() => fauxAssistantMessage([fauxText("Ok.")])], ["one.*", "two.*", "three.*"]);
      expect(most).toBe(3);
    } finally {
      core.runtimeConfigOverride = prev;
      srv.close();
    }
  });
});
