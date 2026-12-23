/**
 * The MCP side of the bridge: one short connection per call, carrying a token minted for that call.
 *
 * Tokens are bound to one server and one tool and live five minutes, so connections are never pooled across calls:
 * each call opens, calls and closes. Tool lists are the same for every task, so they are cached per server.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export type McpTool = {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type ConclaveMeta = {
  label_ids: number[];
  server: string;
  epoch: number;
  task_id: string;
  artifact_ids: string[];
  status: "ok" | "approval_required" | "declined";
  approval_id: string | null;
};

export type McpResult = {
  text: string;
  isError: boolean;
  conclave: ConclaveMeta | undefined;
};

export function parseServers(spec: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of spec.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [name, url] = part.split("=", 2);
    if (name && url) out[name.trim()] = url.trim();
  }
  return out;
}

export class McpBridge {
  readonly servers: Record<string, string>;
  private readonly tools = new Map<string, McpTool[]>();

  constructor(servers?: Record<string, string>) {
    this.servers =
      servers ??
      parseServers(
        process.env.CONCLAVE_MCP_SERVERS ??
          "store1=http://localhost:8201/mcp,docs=http://localhost:8202/mcp,crm=http://localhost:8203/mcp," +
            "actions=http://localhost:8204/mcp,sandbox=http://localhost:8301/mcp",
      );
  }

  private async connect(server: string, token: string): Promise<Client> {
    const url = this.servers[server];
    if (!url) throw new Error(`no MCP server configured for ${server}`);
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "conclave-agents", version: "0.1.0" });
    await client.connect(transport);
    return client;
  }

  /** Tool declarations for a server. Listing still needs a valid token for that server's audience. */
  async list(server: string, token: () => Promise<string>): Promise<McpTool[]> {
    const cached = this.tools.get(server);
    if (cached) return cached;
    const client = await this.connect(server, await token());
    try {
      const { tools } = await client.listTools();
      const out = tools.map((t) => ({
        server,
        name: t.name,
        description: t.description ?? "",
        inputSchema: t.inputSchema as Record<string, unknown>,
      }));
      this.tools.set(server, out);
      return out;
    } finally {
      await client.close();
    }
  }

  cached(server: string): McpTool[] | undefined {
    return this.tools.get(server);
  }

  async call(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    token: string,
    timeoutMs?: number,
  ): Promise<McpResult> {
    const client = await this.connect(server, token);
    const defaultTimeout = server === "sandbox" ? 960_000 : 120_000;
    const envTimeout = Number(process.env.CONCLAVE_MCP_TIMEOUT_MS || "0");
    const effectiveTimeout = timeoutMs ?? (envTimeout > 0 ? envTimeout : defaultTimeout);
    try {
      const result = await client.callTool(
        { name: tool, arguments: args },
        undefined,
        { timeout: effectiveTimeout },
      );
      const content = (result.content ?? []) as { type: string; text?: string }[];
      const text = content.map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`)).join("\n");
      const meta = (result._meta as Record<string, unknown> | undefined)?.conclave as ConclaveMeta | undefined;
      return { text, isError: Boolean(result.isError), conclave: meta };
    } finally {
      await client.close();
    }
  }
}
