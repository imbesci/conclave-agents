/**
 * The MCP side of the bridge: one short connection per call, carrying a token minted for that call (or a stored
 * write-only bearer secret for external third-party MCP servers after broker authorization succeeds).
 *
 * Connections are never pooled across calls. Tool lists are cached per server with a short TTL and keyed on URL and
 * `catalogVersion` so remote connector edits/refreshes take effect immediately without restarting workers.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export type McpTool = {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type DynamicServerConfig = {
  url: string;
  timeoutMs?: number;
  authType?: "broker_jwt" | "bearer_secret" | "none";
  bearerToken?: string;
  catalogVersion?: number;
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

type CacheEntry = {
  tools: McpTool[];
  fetchedAt: number;
  url: string;
  version: number;
};

const DEFAULT_CATALOG_TTL_MS = Number(process.env.CONCLAVE_MCP_CATALOG_TTL_MS ?? 60_000);

export class McpBridge {
  readonly servers: Record<string, string>;
  private readonly tools = new Map<string, CacheEntry>();
  private readonly ttlMs: number;

  constructor(servers?: Record<string, string>, opts?: { catalogTtlMs?: number }) {
    this.servers =
      servers ??
      parseServers(
        process.env.CONCLAVE_MCP_SERVERS ??
          "store1=http://localhost:8201/mcp,docs=http://localhost:8202/mcp,crm=http://localhost:8203/mcp," +
            "actions=http://localhost:8204/mcp,sandbox=http://localhost:8301/mcp",
      );
    this.ttlMs = opts?.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS;
  }

  private async connect(
    server: string,
    token: string | undefined,
    override?: DynamicServerConfig,
  ): Promise<Client> {
    const url = (override?.url || this.servers[server] || "").trim();
    if (!url) throw new Error(`no MCP server configured for ${server}`);
    const authType = override?.authType ?? "broker_jwt";
    const headers: Record<string, string> = {};
    if (authType === "bearer_secret") {
      if (!override?.bearerToken) {
        throw new Error(`connector ${server} uses bearer_secret authentication but no token is available`);
      }
      headers.authorization = `Bearer ${override.bearerToken}`;
    } else if (authType === "broker_jwt" && token) {
      headers.authorization = `Bearer ${token}`;
    }
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: Object.keys(headers).length ? { headers } : undefined,
    });
    const client = new Client({ name: "conclave-agents", version: "0.1.0" });
    await client.connect(transport);
    return client;
  }

  /** Tool declarations for a server. Listing still invokes `token()` so broker policy is checked first. */
  async list(
    server: string,
    token: () => Promise<string>,
    override?: DynamicServerConfig,
  ): Promise<McpTool[]> {
    const url = (override?.url || this.servers[server] || "").trim();
    const version = override?.catalogVersion ?? 0;
    const cached = this.tools.get(server);
    if (
      cached &&
      cached.url === url &&
      cached.version === version &&
      Date.now() - cached.fetchedAt < this.ttlMs
    ) {
      return cached.tools;
    }
    const jwt = await token();
    const client = await this.connect(server, jwt, override);
    try {
      const { tools } = await client.listTools();
      const out = tools.map((t) => ({
        server,
        name: t.name,
        description: t.description ?? "",
        inputSchema: t.inputSchema as Record<string, unknown>,
      }));
      this.tools.set(server, { tools: out, fetchedAt: Date.now(), url, version });
      return out;
    } finally {
      await client.close();
    }
  }

  cached(server: string): McpTool[] | undefined {
    return this.tools.get(server)?.tools;
  }

  invalidate(server?: string): void {
    if (server) this.tools.delete(server);
    else this.tools.clear();
  }

  async call(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    token: string,
    timeoutMs?: number,
    override?: DynamicServerConfig,
  ): Promise<McpResult> {
    const client = await this.connect(server, token, override);
    const defaultTimeout = server === "sandbox" ? 960_000 : 120_000;
    const envTimeout = Number(process.env.CONCLAVE_MCP_TIMEOUT_MS || "0");
    const effectiveTimeout =
      timeoutMs ?? override?.timeoutMs ?? (envTimeout > 0 ? envTimeout : defaultTimeout);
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
