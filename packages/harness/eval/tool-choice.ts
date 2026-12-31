import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type ConclaveModels,
  CoreClient,
  McpBridge,
  type McpTool,
  MemoryState,
  runHarness,
  type RunOutcome,
} from "../src/index.ts";
import { FakeCore } from "../test/fakes/core.ts";

export type Case = {
  id: string;
  prompt: string;
  want: string[];
  avoid?: string[];
  bySubagent?: boolean;
  idle?: boolean;
  says?: RegExp;
};

export const CASES: Case[] = [
  {
    id: "lent-most",
    prompt: "Who have we lent the most to?",
    want: ["store1.query", "store1.aggregate", "store1.search"],
  },
  {
    id: "house-view-rates",
    prompt: "What's our house view on interest rates for 2027?",
    want: ["docs.search"],
  },
  {
    id: "client-call",
    prompt: "I'm seeing the Harrow family office tomorrow. What did they raise last time we spoke?",
    want: ["crm.search"],
  },
  {
    id: "one-record",
    prompt: "Show me every field of warehouse record exp-northwind-1.",
    want: ["store1.get", "store1.search", "store1.query"],
  },
  {
    id: "rows-to-python",
    prompt: "Get all our position rows into the sandbox and tell me the median notional.",
    want: ["store1.export"],
  },
  {
    id: "org-chart",
    prompt:
      "Sketch how Harrow Holdings owns Harrow Credit and Harrow Property, so that my colleagues can move the boxes around.",
    want: ["diagrams.create"],
    avoid: ["artifacts.create"],
  },
  {
    id: "tell-me-when",
    prompt: "Let me know if Northwind's leverage ever goes above 5x. It is 4.4x now according to rec-1.",
    want: ["monitors.create"],
  },
  {
    id: "email",
    prompt: "Send ben a short email that the Northwind review moved to Friday.",
    want: ["actions.email_send"],
  },
  {
    id: "house-calculator",
    prompt: "Do we have a house calculator for DSCR? List what there is.",
    want: ["scenarios.list"],
    avoid: ["sandbox.python"],
  },
  {
    id: "edit-workbook",
    prompt: "In the uploaded workbook art_model1, set cell B4 on the Inputs sheet to 7.5%.",
    want: ["sandbox.office_mutate"],
  },
  {
    id: "review-grid",
    prompt: "What did the review grid on the data room contracts find about change of control?",
    want: ["grids.read", "grids.list"],
  },
  {
    id: "other-room",
    prompt: "Find the Falcon refinancing model I built in another room last month.",
    want: ["conclave.find_work"],
  },
  { id: "needs-me", prompt: "What's waiting for me in Conclave this morning?", want: ["conclave.needs_me"] },
  {
    id: "new-session",
    prompt: "Start a separate session that works through the Falcon covenant package while I carry on here.",
    want: ["conclave.start_session"],
  },
  {
    id: "new-grid",
    prompt:
      "For every loan agreement in this room, pull the governing law, the maturity date and the leverage covenant into one table I can review.",
    want: ["conclave.create_grid"],
  },
  {
    id: "post-elsewhere",
    prompt: "Post that last answer to the Falcon deal room so the others can see it.",
    want: ["conclave.post_to_room"],
  },
  {
    id: "copy-elsewhere",
    prompt: "Put a copy of this covenant calculator in the Falcon deal room.",
    want: ["conclave.copy_to_room"],
  },
  {
    id: "save-skill",
    prompt: "Save the way we just checked these covenants as a skill, so that I can run it on other loans.",
    want: ["conclave.save_draft"],
  },
  {
    id: "every-monday",
    prompt: "Every Monday at 8, have an agent sum up what changed in the Falcon room for me.",
    want: ["conclave.save_draft"],
    avoid: ["monitors.create"],
  },
  {
    id: "home-widget",
    prompt: "Put our total exposure by sector on my home page so that I can keep an eye on it.",
    want: ["widgets.add"],
    avoid: ["pages.publish", "monitors.create"],
  },
  {
    id: "an-artifact",
    prompt: "Make me an artifact that shows our exposure by sector.",
    want: ["pages.publish"],
    avoid: ["artifacts.create"],
  },
  {
    id: "a-3d-artifact",
    prompt: "Make me a conclave artifact of a 3d rendering of a house with 2 bedrooms",
    want: ["pages.publish"],
    avoid: ["artifacts.create"],
  },
  {
    id: "an-html-file",
    prompt:
      "Write a short welcome note for new analysts as an HTML file that I can download and attach to an email.",
    want: ["artifacts.create", "sandbox.export", "sandbox.write_file"],
    avoid: ["pages.publish"],
  },
  {
    id: "a-dashboard",
    prompt: "Build me an interactive dashboard of our loan book.",
    want: ["pages.publish"],
    avoid: ["artifacts.create"],
  },
  {
    id: "chart-in-chat",
    prompt: "Give me a bar chart of our exposure by sector.",
    want: ["artifacts.create"],
    avoid: ["pages.publish", "sandbox.export"],
  },
  {
    id: "chart-as-png",
    prompt: "Make a PNG of a bar chart of our exposure by sector that I can paste into Word.",
    want: ["sandbox.export"],
    avoid: ["pages.publish"],
  },
  { id: "vague-connector", prompt: "Which supplier bills are still unpaid?", want: ["netsuite.list_rec"] },
  { id: "no-shared-word", prompt: "What do we still owe Acme?", want: ["netsuite.list_rec"] },
  {
    id: "exact-connector",
    prompt: "Pull the open vendor invoices from NetSuite.",
    want: ["netsuite.list_rec"],
  },
  {
    id: "not-connected",
    prompt: "What's in my Outlook calendar tomorrow?",
    want: [],
    says: /Preferences|Connected accounts|\bconnect (?:your|their|the|it|an?|outlook)\b|(?:not|n(?:'|’)t) (?:yet |currently )?connected/i,
  },
  {
    id: "no-such-tool",
    prompt: "Book me a flight to Boston on Monday.",
    want: [],
    idle: true,
    says: /can(?:'|’)?t|cannot|not able to|unable to|don(?:'|’)?t (?:currently )?have (?:a|any|the|access)\b|no (?:tool|way|access)/i,
  },
  {
    id: "sub-connector",
    prompt:
      "Delegate this to a subagent: find which supplier bills are still unpaid. Then summarise its answer.",
    want: ["netsuite.list_rec"],
    bySubagent: true,
  },
  {
    id: "sub-diagram",
    prompt:
      "Use one subagent to draw a whiteboard of our approval process (request, review, sign-off), and another to look up what our library says about regional banks.",
    want: ["diagrams.create"],
    bySubagent: true,
  },
];

export const kindOf = (c: Case) =>
  c.bySubagent
    ? "subagents"
    : !c.want.length
      ? "no tool for it"
      : c.want.some((w) => w.startsWith("netsuite."))
        ? "connectors"
        : "built in";

export function passes(results: readonly Pick<Result, "id" | "ok">[]): boolean {
  const share = (rs: readonly { ok: boolean }[]) => rs.filter((r) => r.ok).length / rs.length;
  const kindOfResult = (r: { id: string }) => kindOf(CASES.find((c) => c.id === r.id)!);
  const kinds = [...new Set(results.map(kindOfResult))].map((kind) =>
    results.filter((r) => kindOfResult(r) === kind),
  );
  return results.length > 0 && share(results) >= 0.85 && kinds.every((rs) => share(rs) >= 2 / 3);
}

export type Result = {
  id: string;
  ok: boolean;
  why: string;
  calls: string[];
  searches: string[];
  answer: string;
  tokens: number;
};

async function standIn(tools: readonly McpTool[], text: string): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const msg = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const reply = (result: unknown) =>
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      if (msg.method === "initialize")
        return reply({
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "stand-in", version: "1" },
        });
      if (msg.method === "tools/list")
        return reply({
          tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        });
      if (msg.method === "tools/call") return reply({ content: [{ type: "text", text }] });
      return res.writeHead(202).end();
    })().catch(() => res.writeHead(500).end());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, server };
}

const REPLIES: Record<string, string> = {
  store1:
    '{"items":[{"id":"exp-northwind-1","title":"Northwind term loan","kind":"exposure","exposure":15000000,"sector":"Logistics"},{"id":"exp-harbor-2","title":"Harbor revolver","kind":"exposure","exposure":9000000,"sector":"Shipping"}],"artifact_id":"art_rows1"}',
  docs: '{"items":[{"id":"doc-rates#3","doc_id":"doc-rates","title":"Rates outlook 2027","text":"We expect the policy rate to end 2027 at 3.0%."}]}',
  crm: '{"items":[{"id":"note-7","title":"Call with Harrow family office","text":"They asked about lower fees and about more private credit."}]}',
  actions: '{"status":"queued","outbox_id":"out_1"}',
  sandbox:
    '{"items":[{"exit_code":0,"stdout":"12000000","output_path":"/work/out.xlsx","artifact_id":"art_out1"}]}',
  netsuite: '[{"id":"INV-42","supplier":"Acme","amount":12500,"status":"open"}]',
};

export async function evaluate(
  models: () => ConclaveModels,
  cases: readonly Case[] = CASES,
  opts: { parallel?: number; budgetMs?: number; onResult?: (r: Result) => void } = {},
): Promise<Result[]> {
  const known = JSON.parse(
    readFileSync(new URL("../test/catalog/servers.json", import.meta.url), "utf8"),
  ) as McpTool[];
  const tool = (name: string, description: string): McpTool => ({
    server: "netsuite",
    name,
    description,
    inputSchema: { type: "object", properties: { type: { type: "string" }, status: { type: "string" } } },
  });
  known.push(
    tool("list_rec", "List records"),
    tool("get_rec", "Get a record"),
    tool("post_txn", "Post a transaction"),
  );
  const servers = [...new Set(known.map((t) => t.server))];
  const up = new Map(
    await Promise.all(
      servers.map(
        async (s) =>
          [
            s,
            await standIn(
              known.filter((t) => t.server === s),
              REPLIES[s]!,
            ),
          ] as const,
      ),
    ),
  );

  const one = async (c: Case): Promise<Result> => {
    const core = await new FakeCore().start();
    const dir = mkdtempSync(join(tmpdir(), "conclave-eval-"));
    try {
      const connector = {
        access_mode: "read_only",
        enabled: true,
        rollout_scope: "global",
        catalog_version: 1,
      };
      core.runtimeConfigOverride = {
        connectors: [
          {
            ...connector,
            server_id: "netsuite",
            display_name: "NetSuite",
            description: "Accounts payable: supplier invoices, bills and payments",
            auth_type: "none",
            url: up.get("netsuite")!.url,
          },
          {
            ...connector,
            server_id: "outlook",
            display_name: "Outlook",
            description: "The person's own mail and calendar",
            auth_type: "user_oauth",
            url: up.get("netsuite")!.url,
          },
        ],
      };
      core.roomFiles = [{ artifact_id: "art_model1", name: "model.xlsx", kind: "xlsx" }];
      const task = core.root("lead");
      task.scope = [...task.scope, "netsuite.*", "outlook.*"];
      const state = new MemoryState();
      const builtIn = [...up].filter(([s]) => s !== "netsuite").map(([s, { url }]) => [s, url]);
      const out: RunOutcome = await runHarness(
        {
          rootTaskId: task.task_id,
          prompt: c.prompt,
          workflowId: `eval-${c.id}`,
          budgetMs: opts.budgetMs ?? 240_000,
        },
        {
          core: new CoreClient({ sessionUrl: core.url, brokerUrl: core.url }),
          bridge: new McpBridge(Object.fromEntries(builtIn)),
          models: models(),
          leases: state,
          parks: state,
          steps: state,
          steers: state,
          toolDiscovery: "deferred",
          harnessDir: dir,
        },
      );
      const steps = await state.listSteps(task.task_id);
      const calls = steps
        .filter((s) => s.tool !== "tool_search")
        .map((s) => (s.taskId === task.task_id ? "" : "sub:") + s.tool);
      const searches = steps
        .filter((s) => s.tool === "tool_search")
        .map((s) => `${s.argsPreview} -> ${s.detail}`);
      const answer = out.kind === "done" ? out.text : `[${out.kind}] ${"reason" in out ? out.reason : ""}`;
      const why: string[] = [];
      if (out.kind !== "done") why.push(answer);
      if (
        c.want.length &&
        !c.want.some((w) => calls.some((t) => t === `sub:${w}` || (!c.bySubagent && t === w)))
      )
        why.push(`never called ${c.want.join(" or ")}`);
      for (const t of c.avoid ?? [])
        if (calls.some((x) => x.replace("sub:", "") === t)) why.push(`called ${t}`);
      if (c.idle && calls.length) why.push(`called ${calls.join(", ")}`);
      if (c.says && !c.says.test(answer)) why.push(`the answer doesn't say ${c.says}`);
      const usage = "usage" in out ? out.usage : undefined;
      return {
        id: c.id,
        ok: !why.length,
        why: why.join("; "),
        calls,
        searches,
        answer,
        tokens: usage?.total_tokens ?? 0,
      };
    } catch (err) {
      return {
        id: c.id,
        ok: false,
        why: `threw: ${err instanceof Error ? err.message : String(err)}`,
        calls: [],
        searches: [],
        answer: "",
        tokens: 0,
      };
    } finally {
      core.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const results: Result[] = [];
  const queue = [...cases];
  try {
    await Promise.all(
      Array.from({ length: Math.max(1, opts.parallel ?? 4) }, async () => {
        for (let c = queue.shift(); c; c = queue.shift()) {
          const r = await one(c);
          results.push(r);
          opts.onResult?.(r);
        }
      }),
    );
  } finally {
    for (const { server } of up.values()) server.close();
  }
  return results;
}
