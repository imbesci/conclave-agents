import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { currentTraceHeaders, injectTraceHeaders } from "../observability/trace-headers.ts";
import {
  type CacheEntry,
  type FailureEntry,
  DEFAULT_CATALOG_TTL_MS,
  DEFAULT_BUILTIN_CATALOG_TTL_MS,
  DEFAULT_NEGATIVE_TTL_MS,
  DEFAULT_SESSION_REQUIRED_TTL_MS,
  pruneMap,
  MCP_STATELESS_PROTOCOL_VERSION,
} from "./catalog-cache.ts";
import { assertSafeConnectorUrl } from "./connector-urls.ts";
import { type JsonRpcResponse, parseSseJsonRpc, parseMcpToolResult } from "./json-rpc.ts";
import { parseServers, BUILTIN_MCP_SERVERS, type DynamicServerConfig, type McpResult } from "./types.ts";

export class McpConnections {
  readonly servers: Record<string, string>;
  protected readonly tools = new Map<string, CacheEntry>();
  protected readonly failures = new Map<string, FailureEntry>();
  protected readonly sessionRequiredUrls = new Map<string, number>();
  protected readonly ttlMs: number;
  protected readonly builtinTtlMs: number;
  protected readonly negativeTtlMs: number;
  private readonly sessionRequiredTtlMs: number;

  constructor(
    servers?: Record<string, string>,
    opts?: {
      catalogTtlMs?: number;
      builtinCatalogTtlMs?: number;
      negativeTtlMs?: number;
      sessionRequiredTtlMs?: number;
    },
  ) {
    this.servers =
      servers ??
      parseServers(
        process.env.CONCLAVE_MCP_SERVERS ??
          "store1=http://localhost:8201/mcp,docs=http://localhost:8202/mcp,crm=http://localhost:8203/mcp," +
            "actions=http://localhost:8204/mcp,sandbox=http://localhost:8301/mcp",
      );
    this.ttlMs = opts?.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.builtinTtlMs = opts?.builtinCatalogTtlMs ?? opts?.catalogTtlMs ?? DEFAULT_BUILTIN_CATALOG_TTL_MS;
    this.negativeTtlMs = opts?.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
    this.sessionRequiredTtlMs = opts?.sessionRequiredTtlMs ?? DEFAULT_SESSION_REQUIRED_TTL_MS;
  }

  protected catalogTtlFor(server: string): number {
    return BUILTIN_MCP_SERVERS.has(server) ? this.builtinTtlMs : this.ttlMs;
  }

  private isSessionRequired(rawUrl: string): boolean {
    const expiresAt = this.sessionRequiredUrls.get(rawUrl);
    if (expiresAt === undefined) return false;
    if (Date.now() >= expiresAt) {
      this.sessionRequiredUrls.delete(rawUrl);
      return false;
    }
    return true;
  }

  private rememberSessionRequired(rawUrl: string): void {
    if (this.sessionRequiredTtlMs <= 0) return;
    pruneMap(this.sessionRequiredUrls, (expiresAt, now) => now >= expiresAt);
    this.sessionRequiredUrls.set(rawUrl, Date.now() + this.sessionRequiredTtlMs);
  }

  private resolveRequestTarget(
    server: string,
    token: string | undefined,
    override?: DynamicServerConfig,
  ): { rawUrl: string; parsedUrl: URL; headers: Record<string, string>; isBuiltin: boolean } {
    const rawUrl = (override?.url || this.servers[server] || "").trim();
    if (!rawUrl) throw new Error(`no MCP server configured for ${server}`);
    const isBuiltin = BUILTIN_MCP_SERVERS.has(server);
    const parsedUrl = isBuiltin ? new URL(rawUrl) : assertSafeConnectorUrl(rawUrl);
    const authType = override?.authType ?? (isBuiltin ? "broker_jwt" : "none");
    const headers: Record<string, string> = {};
    if (authType === "bearer_secret" || authType === "user_oauth") {
      if (!override?.bearerToken) {
        throw new Error(`connector ${server} uses ${authType} authentication but no token is available`);
      }
      headers.authorization = `Bearer ${override.bearerToken}`;
    } else if (authType === "broker_jwt" && token) {
      headers.authorization = `Bearer ${token}`;
    }
    return { rawUrl, parsedUrl, headers, isBuiltin };
  }

  protected async connect(
    server: string,
    token: string | undefined,
    override?: DynamicServerConfig,
    connectTimeoutMs?: number,
  ): Promise<Client> {
    const {
      parsedUrl,
      headers,
      isBuiltin: isBuiltinServer,
    } = this.resolveRequestTarget(server, token, override);
    const noRedirectFetch: typeof fetch = async (input, init) => {
      const mergedSignal =
        connectTimeoutMs && !init?.signal ? AbortSignal.timeout(connectTimeoutMs) : init?.signal;
      const mergedHeaders = new Headers(init?.headers);
      if (isBuiltinServer) {
        const traceHdrs = currentTraceHeaders();
        for (const [k, v] of Object.entries(traceHdrs)) {
          if (!mergedHeaders.has(k)) mergedHeaders.set(k, v);
        }
      }
      return fetch(input, {
        ...init,
        headers: mergedHeaders,
        redirect: "error",
        ...(mergedSignal ? { signal: mergedSignal } : {}),
      });
    };
    const transport = new StreamableHTTPClientTransport(parsedUrl, {
      requestInit: Object.keys(headers).length ? { headers } : undefined,
      fetch: noRedirectFetch,
    });
    const client = new Client({ name: "conclave-agents", version: "0.1.0" });
    await client.connect(transport, connectTimeoutMs ? { timeout: connectTimeoutMs } : undefined);
    return client;
  }

  protected async callDirectStateless(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    token: string,
    effectiveTimeout: number,
    override?: DynamicServerConfig,
  ): Promise<McpResult | undefined> {
    const { rawUrl, parsedUrl, headers, isBuiltin } = this.resolveRequestTarget(server, token, override);
    if (!isBuiltin || this.isSessionRequired(rawUrl)) return undefined;

    const reqHeaders: Record<string, string> = {
      ...headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_STATELESS_PROTOCOL_VERSION,
    };
    const traceHdrs = currentTraceHeaders();
    for (const [k, v] of Object.entries(traceHdrs)) {
      if (!(k in reqHeaders)) reqHeaders[k] = v;
    }
    const traceMeta = injectTraceHeaders();
    const requestId = 1;
    const payload = {
      jsonrpc: "2.0",
      id: requestId,
      method: "tools/call",
      params: {
        name: tool,
        arguments: args,
        ...(Object.keys(traceMeta).length ? { _meta: traceMeta } : {}),
      },
    };

    const res = await fetch(parsedUrl, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(effectiveTimeout),
    });

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const rawBody = await res.text();

    if (!res.ok) {
      if (res.status === 400 || res.status === 406) {
        this.rememberSessionRequired(rawUrl);
        return undefined;
      }
      if (res.status === 404 && /session|not found/i.test(rawBody)) {
        this.rememberSessionRequired(rawUrl);
        return undefined;
      }
      if (res.headers.get("mcp-session-id") && res.status < 500) {
        this.rememberSessionRequired(rawUrl);
        return undefined;
      }
      throw new Error(`MCP HTTP ${res.status} from ${server}: ${rawBody.slice(0, 300)}`);
    }

    let rpc: JsonRpcResponse | undefined;
    if (contentType.includes("text/event-stream")) {
      rpc = parseSseJsonRpc(rawBody, requestId);
    } else if (contentType.includes("application/json") || rawBody.trimStart().startsWith("{")) {
      try {
        rpc = JSON.parse(rawBody) as JsonRpcResponse;
      } catch {
        rpc = undefined;
      }
    }
    if (!rpc || typeof rpc !== "object") {
      throw new Error(
        `MCP HTTP ${res.status} from ${server} returned unparseable JSON-RPC response: ${rawBody.slice(0, 300)}`,
      );
    }
    if (rpc.error) {
      const code = rpc.error.code;
      const msg = String(rpc.error.message ?? "");
      throw new Error(`MCP error ${code ?? "unknown"}: ${msg}`);
    }
    if (!rpc.result || typeof rpc.result !== "object") {
      throw new Error(
        `MCP HTTP ${res.status} from ${server} returned JSON-RPC response without result: ${rawBody.slice(0, 300)}`,
      );
    }
    return parseMcpToolResult(rpc.result, isBuiltin);
  }
}
