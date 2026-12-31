import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { McpTool } from "../src/index.ts";

export type StandInServers = Map<string, { url: string; server: Server }>;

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

function knownTools(): McpTool[] {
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
  return known;
}

export async function startStandInServers(): Promise<StandInServers> {
  const known = knownTools();
  const servers = [...new Set(known.map((t) => t.server))];
  return new Map(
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
}
