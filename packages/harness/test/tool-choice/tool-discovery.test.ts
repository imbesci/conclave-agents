import { readFileSync } from "node:fs";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";

import { domainNotes, toolDirectory, toolsNamedIn } from "../../src/tool-search/directory.ts";
import { searchReply } from "../../src/tool-search/replying.ts";
import { findTools } from "../../src/tool-search/matching.ts";
import { type ToolDomain } from "../../src/tool-search/types.ts";
import { conclaveExtension } from "../../src/extension/create.ts";
import { builtinDomain } from "../../src/extension/tool-rules/domains.ts";
import { EAGER_LEAD_TOOLS } from "../../src/extension/tool-rules/eager.ts";
import { FEATURE_TOOLS, type McpBridge, type McpTool } from "../../src/index.ts";

const servers = JSON.parse(
  readFileSync(new URL("../catalog/servers.json", import.meta.url), "utf8"),
) as McpTool[];
const vendor: McpTool[] = [
  ["list_rec", "List records"],
  ["get_rec", "Get a record"],
  ["post_txn", "Post a transaction"],
].map(([name, description]) => ({
  server: "netsuite",
  name: name!,
  description: description!,
  inputSchema: { type: "object", properties: { type: { type: "string" } } },
}));

const { extension } = conclaveExtension([...servers, ...vendor], {
  core: {} as never,
  bridge: {} as McpBridge,
  parks: {} as never,
  workflowId: "wf",
  deferTools: true,
});
const LEFT_OUT = /^(workflow_state|digest|events|questions|memory)__/;
const plain = new Map(FEATURE_TOOLS.map((t) => [t.name.replace(".", "__"), t.description]));
const tools = (extension.tools as ToolRegistration[])
  .filter((t) => t.name.includes("__") && !LEFT_OUT.test(t.name))
  .map((t) => ({ ...t, description: plain.get(t.name) ?? t.description }));
const offered = tools.filter((t) => EAGER_LEAD_TOOLS.has(t.name));
const deferred = tools.filter((t) => t.deferred);
const domainOf = (tool: string) => tool.split("__")[0];
const domains = (d: string): ToolDomain | undefined =>
  d === "netsuite"
    ? {
        description: "Accounts payable: vendor invoices, bills and payments",
        name: "NetSuite ERP",
        instructions: "Verify PO match first. Not for charts or email.",
      }
    : builtinDomain(d);
const find = (query: string, limit?: number) => findTools(query, deferred, offered, domainOf, domains, limit);

const REQUESTS: [string, string[]][] = [
  ["northwind exposure by sector", ["store1__query", "store1__aggregate"]],
  ["portfolio positions", ["store1__query", "store1__search"]],
  ["firm data warehouse", ["store1__query", "store1__search"]],
  ["loan book concentration", ["store1__query"]],
  ["credit limits utilization", ["store1__query"]],
  ["total holdings by rating", ["store1__query", "store1__aggregate"]],
  ["export positions to CSV for python", ["store1__export"]],
  ["research memo", ["docs__search"]],
  ["find internal research reports", ["docs__search"]],
  ["investment committee memo", ["docs__search"]],
  ["read the full document", ["docs__read"]],
  ["what did the client say in the last meeting", ["crm__search"]],
  ["customer relationship history", ["crm__search"]],
  ["CRM", ["crm__search"]],
  ["client contact", ["crm__search"]],
  ["send a message to a colleague", ["actions__email_send"]],
  ["notify the team", ["actions__email_send"]],
  ["alert me when a covenant is breached", ["monitors__create"]],
  ["watch a figure and tell me if it changes", ["monitors__create"]],
  ["set a reminder", ["monitors__create"]],
  ["draw an org chart", ["diagrams__create"]],
  ["whiteboard", ["diagrams__create"]],
  ["bar chart", ["artifacts__create"]],
  ["interactive dashboard", ["pages__publish"]],
  ["publish artifact page", ["pages__publish"]],
  ["edit excel workbook", ["sandbox__office_mutate"]],
  ["modify powerpoint deck", ["sandbox__office_mutate"]],
  ["run shell command", ["sandbox__exec"]],
  ["DCF model", ["scenarios__create", "scenarios__run"]],
  ["IRR calculator", ["scenarios__create", "scenarios__run", "scenarios__list"]],
  ["data room questionnaire answers", ["grids__read", "grids__list"]],
  ["what is waiting for me", ["conclave__needs_me"]],
  ["my inbox", ["conclave__needs_me"]],
  ["find my earlier work in another room", ["conclave__find_work"]],
  ["start a new session", ["conclave__start_session"]],
  ["set up a review grid", ["conclave__create_grid"]],
  ["post an answer to another room", ["conclave__post_to_room"]],
  ["copy a calculator to another room", ["conclave__copy_to_room"]],
  ["save this as a skill", ["conclave__save_draft"]],
  [
    "scheduled workflow",
    ["conclave__save_draft", "workflows__list", "workflows__update_draft", "workflows__instantiate"],
  ],
  ["vendor invoices", ["netsuite__list_rec"]],
  ["accounts payable", ["netsuite__list_rec"]],
  ["biggest borrowers", ["store1__query"]],
  ["change in exposure since last quarter", ["store1__query"]],
  ["prepare for a call with an investor", ["crm__search"]],
  ["share the results by email", ["actions__email_send"]],
  ["put this figure on my homepage", ["widgets__add"]],
  ["change a home widget", ["widgets__update"]],
  ["stop a monitor", ["monitors__pause"]],
  ["update the flowchart", ["diagrams__update"]],
  ["change the title of the chart", ["artifacts__revise"]],
  ["sensitivity analysis on leverage", ["scenarios__create", "scenarios__run"]],
  ["pay a supplier bill", ["netsuite__post_txn"]],
  ["ERP", ["netsuite__list_rec"]],
];

describe("a request", () => {
  it.each(REQUESTS)("%s", (query, wanted) => {
    const { load, present } = find(query);
    expect([...present, ...load]).toEqual(expect.arrayContaining([expect.toBeOneOf(wanted)]));
  });
});

describe("a search", () => {
  it("can't bridge words that no tool shares, so the ways into the firm's data are there from the start", () => {
    for (const q of ["who have we lent the most to", "house view on interest rates"]) {
      expect(find(q).present, q).not.toEqual(
        expect.arrayContaining([expect.toBeOneOf(["store1__query", "docs__search"])]),
      );
    }
    const names = offered.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "store1__search",
        "store1__query",
        "docs__search",
        "docs__read",
        "crm__search",
      ]),
    );
  });

  it("loads exactly the tools it names, however they are written, and no others", () => {
    expect(find("store1__get, store1.aggregate")).toEqual({
      load: ["store1__get", "store1__aggregate"],
      present: [],
      more: [],
    });
    expect(find("STORE1.GET").load).toEqual(["store1__get"]);
    expect(find("store1__get store1__search")).toEqual({
      load: ["store1__get"],
      present: ["store1__search"],
      more: [],
    });
    expect(find("store1__get for one record", 3).load[0]).toBe("store1__get");
  });

  it("loads a domain by its name", () => {
    for (const q of ["netsuite", "NetSuite tools", "netsuite.*", "netsuite__"]) {
      expect(find(q).load.sort(), q).toEqual([
        "netsuite__get_rec",
        "netsuite__list_rec",
        "netsuite__post_txn",
      ]);
    }
    expect(find("diagrams", 1).load, "whatever limit it names").toHaveLength(4);
    const many = Array.from({ length: 40 }, (_, i) => ({
      name: `erp__t${i}`,
      description: "x",
      parameters: {},
    }));
    const { load, more } = findTools("erp", many, [], domainOf, () => undefined);
    expect([load.length, more.length]).toEqual([12, 28]);
  });

  it("says what is there already instead of loading the next best", () => {
    for (const [q, there] of [
      ["search the data warehouse", "store1__search"],
      ["run python", "sandbox__python"],
      ["client notes", "crm__search"],
    ] as const) {
      const outcome = find(q);
      expect(outcome.present, q).toContain(there);
      expect(outcome.load, q).toEqual([]);
      expect(
        searchReply(q, outcome, () => "What it does.", []),
        q,
      ).toMatch(/^You have .* already/);
    }
  });

  it("doesn't load what shares a chance word with the query, but names it", () => {
    const outcome = find("book a flight to Boston");
    expect(outcome).toMatchObject({ load: [], present: [] });
    const reply = searchReply("book a flight to Boston", outcome, () => "", [
      { name: "crm", description: "Client notes" },
    ]);
    expect(reply).toContain("nothing was loaded");
    expect(reply).toContain("- crm: Client notes");
    for (const q of [
      "order a pizza",
      "translate this into French",
      "play some music tonight",
      "what's the weather in Paris",
      "fix my bicycle tyre",
    ]) {
      expect(find(q), q).toMatchObject({ load: [], present: [] });
    }
    expect(find("send email").load, "an admin's words on what a service isn't for").toEqual([
      "actions__email_send",
    ]);
  });

  it("describes what fits as well as a tool that is there", () => {
    const outcome = find("edit the uploaded xlsx");
    expect(outcome.load).toEqual([]);
    expect(outcome.fits).toContain("sandbox__office_mutate");
    expect(searchReply("x", outcome, (n) => `What ${n} does.`, [])).toContain(
      "- sandbox__office_mutate: What sandbox__office_mutate does.",
    );
  });

  it("knows a tool by its name in words, or by its name in its domain", () => {
    for (const q of ["store1 get", "mcp__store1__get", "store1 get tool"])
      expect(find(q).load, q).toEqual(["store1__get"]);
    expect(find("get").load.sort()).toEqual(["crm__get", "store1__get"]);
    expect(find("list_rec").load).toEqual(["netsuite__list_rec"]);
  });

  it("loads several domains by their names, some of each", () => {
    const loaded = find("netsuite and monitors").load;
    expect(loaded).toEqual(
      expect.arrayContaining([
        "monitors__create",
        "monitors__list",
        "monitors__pause",
        "netsuite__get_rec",
        "netsuite__list_rec",
        "netsuite__post_txn",
      ]),
    );
    expect(loaded.length).toBeLessThanOrEqual(12);
    const many = ["a1", "b1"].flatMap((d) =>
      Array.from({ length: 20 }, (_, i) => ({ name: `${d}__t${i}`, description: "x", parameters: {} })),
    );
    const { load } = findTools("a1, b1", many, [], domainOf, () => undefined);
    expect([load.length, load.filter((n) => n.startsWith("a1")).length]).toEqual([12, 6]);
  });

  it("isn't led by the word tool, by numbers or by how a word ends", () => {
    expect(find("tools for charts").load).toEqual(find("charts").load);
    expect(
      find("need a tool to modify the Inputs sheet cell B4 in an uploaded Excel workbook to 7.5%").load[0],
    ).toBe("sandbox__office_mutate");
    expect(find("show me all my tools")).toEqual({ load: [], present: [], more: [] });
    expect(find("emailed").load).toEqual(["actions__email_send"]);
    expect(find("monitoring covenants").load).toContain("monitors__create");
    expect(find("whiteboards").load[0]).toBe("diagrams__create");
  });

  it("goes by an admin's guidance where they wrote no description", () => {
    const sfdc: McpTool[] = ["list_rec", "get_rec"].map((name) => ({
      server: "sfdc",
      name,
      description: "Records",
      inputSchema: { type: "object", properties: {} },
    }));
    const made = conclaveExtension([...servers, ...sfdc], {
      core: {} as never,
      bridge: {} as McpBridge,
      parks: {} as never,
      workflowId: "wf",
      deferTools: true,
      connectorMeta: new Map([
        [
          "sfdc",
          {
            server_id: "sfdc",
            display_name: "Salesforce",
            instructions: "Use for pipeline and opportunities.",
          } as never,
        ],
      ]),
    });
    const all = (made.extension.tools as ToolRegistration[]).filter((t) => t.name.includes("__"));
    const run = async (query: string) => {
      const api = { agent: async () => ({ tools: [], deferred: all }), snapshot: async () => undefined };
      return JSON.stringify(
        await (made.search.execute as (...a: unknown[]) => Promise<unknown>)({ query }, api, {}),
      );
    };
    return Promise.all(
      ["pipeline", "opportunities", "Salesforce"].map(async (q) =>
        expect(await run(q), q).toContain('"addTools":["sfdc__'),
      ),
    );
  });

  it("says which of the names it is given don't exist", () => {
    expect(find("store1__get, store1__nope")).toEqual({
      load: ["store1__get"],
      present: [],
      more: [],
      unknown: ["store1__nope"],
    });
    expect(
      searchReply("store1__nope", find("store1__nope"), () => "", [{ name: "crm", description: "x" }]),
    ).toMatch(/^There is no tool named store1__nope\.[^]*- crm: x/);
  });

  it("keeps to its limit, whatever number it is given, and names the rest", () => {
    expect(find("chart", 1).load).toHaveLength(1);
    expect(find("chart", 1).more.length).toBeGreaterThan(0);
    for (const odd of [0, -4, Number.NaN, 0.5])
      expect(find("chart", odd).load.length, String(odd)).toBeLessThanOrEqual(5);
    expect(find("a chart, file, room, version or title", 500).load.length).toBeLessThanOrEqual(20);
  });

  it("never comes back empty-handed without saying what there is", () => {
    const outcome = find("zzz qqq");
    expect(outcome).toEqual({ load: [], present: [], more: [] });
    const reply = searchReply("zzz qqq", outcome, () => "", [{ name: "crm", description: "Client notes" }]);
    expect(reply).toContain("No tool matches");
    expect(reply).toContain("- crm: Client notes");
    expect(searchReply("zzz", outcome, () => "", [])).toContain("no other tools");
    expect(find("   ").load).toEqual([]);
  });
});

describe("the directory in the prompt", () => {
  it("names every tool that can be loaded, with an admin's guidance", () => {
    const lines = toolDirectory(
      deferred.map((t) => t.name),
      domainOf,
      domains,
    );
    for (const t of deferred) expect(lines.join("\n")).toContain(t.name);
    expect(lines.find((l) => l.startsWith("- netsuite"))).toBe(
      "- netsuite, called NetSuite ERP (3 tools): Accounts payable: vendor invoices, bills and payments. Tools: netsuite__get_rec, netsuite__list_rec, netsuite__post_txn. Guidance: Verify PO match first. Not for charts or email.",
    );
    expect(lines.join("\n").length, "about what one Office tool takes").toBeLessThan(5100);
  });

  it("says what a domain is not for, which a search doesn't go by", () => {
    expect(toolDirectory(["artifacts__create"], domainOf, domains)[0]).toContain(
      'HTML or SVG files. For diagrams and whiteboards, use diagrams. When people say "an artifact" they mean a web page with its own link: use pages. HTML here is for when they want a file. Tools:',
    );
    const { load } = find("whiteboards");
    expect(load[0]).toBe("diagrams__create");
    expect(load, "only the tool that mentions whiteboards itself").not.toEqual(
      expect.arrayContaining([expect.toBeOneOf(["artifacts__read", "artifacts__revise"])]),
    );
  });

  it("stays the same whichever are loaded, and small when there are many", () => {
    const names = Array.from({ length: 300 }, (_, i) => `d${i % 10}__t${i}`);
    const lines = toolDirectory(names, domainOf, () => undefined);
    expect(toolDirectory([...names].reverse(), domainOf, () => undefined)).toEqual(lines);
    expect(lines).toHaveLength(10);
    expect(lines.join("\n").match(/__t/g)).toHaveLength(20 * 10);
    expect(lines[0]).toContain("d0 (30 tools)");
    expect(lines[9]).toContain('and 10 more, which a search for "d9"');
  });

  it("leaves guidance on tools that are there from the start to a list of its own", () => {
    expect(domainNotes(["netsuite__get_rec", "crm__search"], new Set(), domainOf, domains)).toEqual([
      "- netsuite, called NetSuite ERP: Accounts payable: vendor invoices, bills and payments. Guidance: Verify PO match first. Not for charts or email.",
    ]);
    expect(domainNotes(["netsuite__get_rec"], new Set(["netsuite"]), domainOf, domains)).toEqual([]);
  });
});

describe("the tools a text names", () => {
  const known = ["store1.get", "store1.get_all", "store1.search", "erp.v2.list"].map((full) => ({
    name: full.replace(".", "__"),
    full,
  }));
  it.each([
    ["Use `store1__get`.", ["store1__get"]],
    ["Call store1.get. Then stop", ["store1__get"]],
    ["store1.get_all only", ["store1__get_all"]],
    ["all of store1.*", ["store1__get", "store1__get_all", "store1__search"]],
    ["see mystore1.get and store1.getter, store1", []],
    ["erp.v2.list", ["erp__v2.list"]],
    ["STORE1.GET", ["store1__get"]],
    ["all of store1__*", ["store1__get", "store1__get_all", "store1__search"]],
    ["the regex mystore1.* and x.erp.*", []],
  ])("%s", (text, wanted) => {
    expect(toolsNamedIn(text, known)).toEqual(wanted);
  });

  it("are taken one by one first, then some of each domain", () => {
    const many = ["a", "b"].flatMap((d) =>
      Array.from({ length: 20 }, (_, i) => ({ name: `${d}__t${i}`, full: `${d}.t${i}` })),
    );
    expect(toolsNamedIn("a.*, b.* and b.t19", many, 5)).toEqual([
      "b__t19",
      "a__t0",
      "b__t0",
      "a__t1",
      "b__t1",
    ]);
  });
});
