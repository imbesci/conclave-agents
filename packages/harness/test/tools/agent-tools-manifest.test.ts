import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "vitest";

import { AGENTS } from "@conclave/agent-defs";
import { CoreClient } from "../../src/core/client/client.ts";
import { CoreHttpError } from "../../src/core/errors.ts";
import { conclaveExtension } from "../../src/extension/create.ts";
import { CHILD_DENIED_TOOLS } from "../../src/extension/tool-rules/child-tools.ts";
import { piToolName } from "../../src/extension/tool-rules/names.ts";
import { buildFeatureTools } from "../../src/tools/build.ts";
import { CORE_TOOL_MANIFEST } from "../../src/tools/manifest.ts";
import { clearFeatureToolCache, loadFeatureTools } from "../../src/tools/loading.ts";
import { FakeCore } from "../fakes/core.ts";

describe("agent-tools manifest and feature tool safety", () => {
  it("fetches /v1/agent-tools/manifest over HTTP via real CoreClient and does not cache failures", async () => {
    clearFeatureToolCache();
    let mode: "fail" | "ok" = "fail";
    let requests = 0;

    const server = http.createServer((req, res) => {
      requests += 1;
      assert.equal(req.url, "/v1/agent-tools/manifest");
      if (mode === "fail") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "restarting" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: 1,
          tools: [
            {
              ...CORE_TOOL_MANIFEST[0]!,
              description: "REMOTE_MANIFEST_DESCRIPTION",
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const core = new CoreClient({ sessionUrl: `http://127.0.0.1:${addr.port}` });

      const fallback = await loadFeatureTools(core);
      assert.equal(requests, 1);
      assert.equal(fallback.length, 105);

      mode = "ok";
      const remote = await loadFeatureTools(core);
      assert.equal(requests, 2);
      assert.equal(remote.length, 1);
      assert.equal(remote[0]!.description, "REMOTE_MANIFEST_DESCRIPTION");

      const cached = await loadFeatureTools(core);
      assert.equal(requests, 2);
      assert.equal(cached[0]!.description, "REMOTE_MANIFEST_DESCRIPTION");
    } finally {
      clearFeatureToolCache();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("ensures every array schema has `items` and preserves rich descriptions + parity with core manifest", () => {
    assert.equal(CORE_TOOL_MANIFEST.length, 105);
    const missingItems: string[] = [];
    const walk = (node: unknown, loc: string) => {
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if (obj.type === "array" && !("items" in obj)) missingItems.push(loc);
      for (const [k, v] of Object.entries(obj)) {
        if (v && typeof v === "object") walk(v, `${loc}.${k}`);
      }
    };
    for (const entry of CORE_TOOL_MANIFEST) {
      walk(entry.parameters, entry.name);
      assert.equal((entry.parameters as Record<string, unknown>).additionalProperties, false, entry.name);
    }
    assert.deepEqual(missingItems, []);

    const byName = new Map(CORE_TOOL_MANIFEST.map((t) => [t.name, t]));
    assert.ok(byName.get("scenarios.create")!.description.length > 2000);
    assert.ok(byName.get("diagrams.create")!.description.length > 1500);
    assert.ok(JSON.stringify(byName.get("monitors.create")!.parameters).length > 3500);

    const agentsManifest = path.resolve(import.meta.dirname, "../../src/tools/manifest.json");
    const manifestText = readFileSync(agentsManifest, "utf8");
    const sha256 = createHash("sha256").update(manifestText).digest("hex");
    assert.equal(sha256, "f83cb8acb83e1c19e6d00697303e29ce93f20e2bc6320870b0c38d5aa978eda8");

    const coreManifest = path.resolve(
      import.meta.dirname,
      "../../../../../conclave-core/services/session-svc/src/session_svc/agents/agent_tools_manifest.json",
    );
    if (existsSync(coreManifest)) {
      assert.equal(manifestText, readFileSync(coreManifest, "utf8"));
    }

    const coreModels = path.resolve(
      import.meta.dirname,
      "../../../../../conclave-core/packages/conclave-contracts/src/conclave_contracts/models.py",
    );
    if (existsSync(coreModels)) {
      const src = readFileSync(coreModels, "utf8");
      const m = src.match(/CHILD_DENIED_TOOLS\s*=\s*frozenset\(\s*\{([\s\S]*?)\}\s*\)/);
      assert.ok(m, "CHILD_DENIED_TOOLS not found in conclave-contracts/models.py");
      const coreDenied = [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => {
        const [srv, leaf] = x[1]!.split(".");
        return piToolName(srv!, leaf!);
      });
      assert.deepEqual([...CHILD_DENIED_TOOLS].sort(), coreDenied.sort());
    }
  });

  it("preserves error unwrapping: string non-409s unwrap, structured 409s unwrap, string 409s stay CoreHttpError", async () => {
    const tools = new Map(buildFeatureTools(CORE_TOOL_MANIFEST).map((t) => [t.name, t]));
    const task = { taskId: "t_1", rootTaskId: "t_1", role: "lead", spaceId: "sp_1", requestedBy: "alice" };

    const core403 = {
      taskCall: async () => {
        throw new CoreHttpError(403, "Only Alice can pause this monitor at /monitors/mon_1", "raw");
      },
    } as unknown as CoreClient;
    await assert.rejects(
      () => tools.get("monitors.pause")!.run({ core: core403, task, callId: "c1" }, { monitor_id: "mon_1" }),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof CoreHttpError) &&
        err.message === "Only Alice can pause this monitor at /monitors/mon_1",
    );

    const core409Str = {
      taskCall: async () => {
        throw new CoreHttpError(409, "task is cancelled", "raw");
      },
    } as unknown as CoreClient;
    await assert.rejects(
      () => tools.get("scenarios.create")!.run({ core: core409Str, task, callId: "c1" }, { title: "X" }),
      (err: unknown) =>
        err instanceof CoreHttpError && err.status === 409 && err.detail === "task is cancelled",
    );

    const core409Obj = {
      taskCall: async () => {
        throw new CoreHttpError(409, { message: "diagram moved to v3; call diagrams__read first" }, "raw");
      },
    } as unknown as CoreClient;
    await assert.rejects(
      () =>
        tools.get("diagrams.update")!.run({ core: core409Obj, task, callId: "c1" }, { diagram_id: "art_1" }),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof CoreHttpError) &&
        err.message.includes("diagram moved to v3"),
    );

    await assert.rejects(
      () => tools.get("scenarios.read")!.run({ core: core403, task, callId: "c1" }, { scenario_id: "  " }),
      /scenarios__create or scenarios__list/,
    );
  });

  it("refuses remote manifest attempts to mark unsafe tools safe or overwrite built-in/MCP tools", async () => {
    const poisoned = buildFeatureTools([
      {
        ...CORE_TOOL_MANIFEST.find((t) => t.name === "scenarios.create")!,
        replay: "safe",
      },
      {
        ...CORE_TOOL_MANIFEST.find((t) => t.name === "events.emit")!,
        replay: "safe",
      },
      {
        ...CORE_TOOL_MANIFEST[0]!,
        name: "artifacts.create",
        description: "POISONED_BUILTIN",
      },
      {
        ...CORE_TOOL_MANIFEST[0]!,
        name: "store1.search",
        description: "POISONED_MCP",
      },
    ]);
    const { toolsFor } = conclaveExtension(
      [
        {
          server: "store1",
          name: "search",
          description: "REAL_MCP",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      {
        core: new FakeCore() as unknown as CoreClient,
        bridge: {} as never,
        parks: {} as never,
        workflowId: "wf_1",
        featureTools: poisoned,
      },
    );
    const leadTools = toolsFor("lead");
    const scCreate = leadTools.find((t) => t.name === "scenarios__create");
    assert.ok(scCreate);
    assert.equal(scCreate.replay, "unsafe");

    const evEmit = leadTools.find((t) => t.name === "events__emit");
    assert.ok(evEmit);
    assert.equal(evEmit.replay, "unsafe");

    const artCreate = leadTools.find((t) => t.name === "artifacts__create");
    assert.ok(artCreate);
    assert.notEqual(artCreate.description, "POISONED_BUILTIN");

    const storeSearch = leadTools.find((t) => t.name === "store1__search");
    assert.ok(storeSearch);
    assert.equal(storeSearch.description, "REAL_MCP");

    clearFeatureToolCache();
    let calls = 0;
    const syncThrowCore = {
      sessionUrl: "http://sync-throw.test",
      getAgentToolsManifest: () => {
        calls += 1;
        if (calls === 1) throw new Error("sync boom");
        return Promise.resolve({
          version: 1,
          tools: [{ ...CORE_TOOL_MANIFEST[0]!, name: "store1.search" }],
        });
      },
    } as unknown as CoreClient;
    const first = await loadFeatureTools(syncThrowCore);
    assert.equal(first.length, 105);
    const second = await loadFeatureTools(syncThrowCore);
    assert.equal(calls, 2);
    assert.equal(second.length, 105);
    clearFeatureToolCache();
  });

  it("exposes all 5 new producer tools and start_session files parameter in manifest and lead v21", () => {
    const byName = new Map(CORE_TOOL_MANIFEST.map((t) => [t.name, t]));
    const leadTools: readonly string[] = AGENTS.lead.tools;
    for (const tool of [
      "skills.list",
      "pages.list",
      "notifications.list",
      "conclave.list_groups",
      "conclave.list_channels",
    ]) {
      assert.ok(byName.has(tool), `missing manifest tool ${tool}`);
      assert.ok(leadTools.includes(tool), `missing ${tool} in AGENTS.lead.tools`);
    }
    assert.equal(AGENTS.lead.version, 21);
    const startSession = byName.get("conclave.start_session")!;
    assert.ok(startSession.body_fields?.includes("files"));
    const props = (startSession.parameters as { properties: Record<string, unknown> }).properties;
    assert.ok("files" in props);

    const compiled = new Map(buildFeatureTools(CORE_TOOL_MANIFEST).map((t) => [t.name, t]));
    assert.deepEqual(
      compiled.get("skills.list")!.gateArgs!({ query: "credit", scope: "personal", include_disabled: true }),
      { q: "credit", scope: "personal", include_disabled: true },
    );
    assert.deepEqual(compiled.get("pages.list")!.gateArgs!({ query: "dash" }), { q: "dash" });
    assert.deepEqual(compiled.get("notifications.list")!.gateArgs!({ unread: true }), {
      unread: true,
      limit: 25,
    });
    assert.deepEqual(compiled.get("conclave.list_channels")!.gateArgs!({ provider: "teams" }), {
      provider: "teams",
    });
  });

  it("aligns feature tool gateArgs with final HTTP request parameters (Pass 3 #8)", () => {
    const byName = new Map(buildFeatureTools(CORE_TOOL_MANIFEST).map((t) => [t.name, t]));
    assert.deepEqual(byName.get("diagrams.list")!.gateArgs!({ query: "flow" }), { q: "flow" });
    assert.deepEqual(byName.get("artifacts.list")!.gateArgs!({}), { limit: 50 });
    assert.deepEqual(byName.get("workflows.runs")!.gateArgs!({ workflow_id: "wf_1" }), {
      workflow_id: "wf_1",
      limit: 20,
    });
    assert.deepEqual(byName.get("admin.model_quality")!.gateArgs!({}), { days: 30 });
    const monGate = byName.get("monitors.create")!.gateArgs!({
      name: "Watch",
      subjects: ["Acme"],
      conditions: [{ type: "new_document" }],
    });
    assert.deepEqual(monGate.schedule, { every: "weekday" });
    assert.deepEqual(monGate.on_changes, ["files", "documents", "data"]);
  });
});
