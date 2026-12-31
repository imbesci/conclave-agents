import { describe, expect, it } from "vitest";
import { forRun, isReplaySafe } from "../../../src/index.ts";
import { EAGER_LEAD_TOOLS } from "../../../src/extension/tool-rules/eager.ts";
import { core, store1, deps, say, use, piece, statusOf, run, one } from "./setup.ts";

describe("the tools at hand", () => {
  const FILE_TOOLS = ["export", "load_data", "office_create", "office_inspect", "render_deliverable"].map(
    (n) => `sandbox__${n}`,
  );
  const deferred = () => deps({ toolDiscovery: "deferred" });

  it("include what file work needs, for a lead and a subagent", async () => {
    const { turns } = await one({}, undefined, deferred());
    expect(turns.lead[0]!.offered).toEqual(
      expect.arrayContaining([...FILE_TOOLS, "sandbox__copy_from_subagent"]),
    );
    expect(turns.lead[0]!.offered).not.toContain("sandbox__office_mutate");
    expect(turns.child[0]!.offered).toEqual(
      expect.arrayContaining([...FILE_TOOLS, "sandbox__seed_from_parent"]),
    );
    for (const t of [turns.lead[0]!, turns.child[0]!]) {
      expect(t.offered).toContain("store1__search");
      expect(t.offered).not.toContain("store1__get");
    }
    expect(turns.child[0]!.offered).not.toContain("sandbox__copy_from_subagent");
  });

  it("include every tool that the guidelines and the subagent's instructions name", async () => {
    const { turns } = await one({}, undefined, deferred());
    for (const t of [turns.lead[0]!, turns.child[0]!]) {
      const told = t.system.replace(/<available_tools>[^]*?<\/available_tools>/, "");
      const named = [...told.matchAll(/`([a-z0-9_]+__[a-z0-9_]+)`/g)].map((m) => m[1]!);
      expect(named).toContain("sandbox__load_data");
      expect(told).toMatch(
        /Asked for a chart, make it with `artifacts__create`[^\n]*load it with `tool_search`/,
      );
      expect(t.offered).toEqual(expect.arrayContaining(named.filter((n) => n !== "artifacts__create")));
    }
  });

  it("include what the lead has loaded, and what it names, but nothing the subagent may not use", async () => {
    const { turns } = await run(
      (t) =>
        t.n === 0
          ? use(["tool_search", { query: "diagrams.list" }])
          : t.n === 1
            ? use(piece({ preload_tools: ["store1.get", "artifacts__read", "nope", "sandbox.reset"] }))
            : say("All in."),
      undefined,
      deferred(),
    );
    expect(turns.lead[1]!.offered).toContain("diagrams__list");
    expect(turns.child[0]!.offered).toEqual(
      expect.arrayContaining(["diagrams__list", "store1__get", "artifacts__read"]),
    );
    expect(turns.child[0]!.offered).not.toContain("sandbox__reset");
    expect(statusOf(turns.lead[2]!.last).notes).toEqual([
      "preload_tools was ignored for tools the subagent doesn't have: nope, sandbox.reset",
    ]);
  });

  it("don't widen a subagent that is limited", async () => {
    const { turns, status } = await one(
      { allowed_tools: ["sandbox.python"], preload_tools: ["store1.search"] },
      undefined,
      deferred(),
    );
    expect(turns.child[0]!.offered).toEqual(["sandbox__python"]);
    expect(status.notes![0]).toContain("store1.search");
  });

  it("include those that the subagent's brief names", async () => {
    const { turns } = await one(
      { task: "PIECE one: read rec-1 with store1.get, then draw it." },
      undefined,
      deferred(),
    );
    expect(turns.child[0]!.offered).toContain("store1__get");
    expect(turns.child[0]!.offered).not.toContain("diagrams__create");
  });

  it("come with an admin's guidance on a service, also for a subagent with too few to search", async () => {
    core.runtimeConfigOverride = {
      connectors: [
        {
          server_id: "store1",
          display_name: "Warehouse",
          url: store1.url,
          description: "Positions",
          instructions: "Use the latest close.",
          access_mode: "read_write",
          auth_type: "broker_jwt",
          enabled: true,
          rollout_scope: "global",
          catalog_version: 1,
        },
      ],
    };
    const { turns } = await one({ allowed_tools: ["store1.*"] }, undefined, deferred());
    expect(turns.lead[0]!.system).toContain("Guidance: Use the latest close.");
    const child = turns.child[0]!.system;
    expect(child).not.toContain("<available_tools>");
    expect(child).toContain(
      "- store1 [read/write, approval-gated]: Positions. Guidance: Use the latest close.",
    );
    expect(
      (await one({ allowed_tools: ["sandbox.python"] }, undefined, deferred())).turns.child[0]!.system,
    ).not.toContain("latest close");
  });

  it("leave the list of the others as it was when one is loaded", async () => {
    const { turns } = await run(
      (t) => (t.n ? say("Ok.") : use(["tool_search", { query: "store1.get" }])),
      undefined,
      deferred(),
    );
    expect(turns.lead[1]!.offered).toContain("store1__get");
    const lists = turns.lead.map((t) =>
      [...t.system.matchAll(/<available_tools>[^]*?<\/available_tools>/g)].map((m) => m[0]),
    );
    expect(lists[0]).toHaveLength(1);
    expect(lists[1]).toEqual(lists[0]);
  });

  it("let only a lead copy from a subagent, and never twice after a crash", () => {
    const tool = { name: "sandbox__copy_from_subagent" } as Parameters<typeof forRun>[0][number];
    expect(forRun([tool], "root")).toEqual([tool]);
    expect(forRun([tool], "child")).toEqual([]);
    expect(isReplaySafe("sandbox.copy_from_subagent", new Set(["sandbox.copy_from_subagent"]))).toBe(false);
    expect(EAGER_LEAD_TOOLS.has(tool.name)).toBe(true);
  });
});

describe("the facts about the sandbox", () => {
  it("reach the lead and the subagent whatever an admin wrote for their roles", async () => {
    core.runtimeConfigOverride = { system_prompts: { lead: "Be brief.", subagent: "Be quick." } };
    const { turns } = await one({});
    for (const t of [turns.lead[0]!, turns.child[0]!]) {
      expect(t.system).toMatch(/Be (brief|quick)\./);
      expect(t.system).toContain("no `pip install`, no LibreOffice, no python-pptx");
      expect(t.system).toContain("`sandbox__office_create` or `sandbox__render_deliverable`");
      expect(t.system).toContain("template_artifact_id");
      expect(t.system).toContain("Export a complete first version");
    }
  });

  it("name only tools the conversation has", async () => {
    const { turns } = await one({ allowed_tools: ["sandbox.python"] });
    expect(turns.child[0]!.system).toContain("no LibreOffice");
    expect(turns.child[0]!.system).not.toMatch(
      /<sandbox>[^]*sandbox__(load_data|export|office_create|office_inspect|office_mutate)[^]*<\/sandbox>/,
    );
    expect((await one({ allowed_tools: ["store1.search"] })).turns.child[0]!.system).not.toContain(
      "<sandbox>",
    );
  });
});
