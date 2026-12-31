import { type JsonRpcResponse, parseSseJsonRpc, parseMcpToolResult } from "./json-rpc.ts";
import { canonicalJson, intersectSharedOAuthResults } from "./shared-oauth.ts";
import { normalizeReadOnlyAllowlist, isCustomToolAllowed } from "./catalog-listing.ts";
import { listAllTools } from "./catalog-listing.ts";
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
import { CUSTOM_LIST_TIMEOUT_MS } from "./timeouts.ts";
import { resolveMcpCallTimeout } from "./timeouts.ts";
import { assertSafeConnectorUrl } from "./connector-urls.ts";
import {
  parseServers,
  BUILTIN_MCP_SERVERS,
  type DynamicServerConfig,
  type McpResult,
  type McpTool,
} from "./types.ts";
import { createHash } from "crypto";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp";
import { Client } from "@modelcontextprotocol/sdk/client";
import { createLogger, injectTraceHeaders, currentTraceHeaders } from "../observability.ts";

export const mcpLog = createLogger("conclave.harness.mcp");
export class McpBridge {
  readonly servers: Record<string, string>;
  private readonly tools = new Map<string, CacheEntry>();
  private readonly failures = new Map<string, FailureEntry>();
  private readonly sessionRequiredUrls = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly builtinTtlMs: number;
  private readonly negativeTtlMs: number;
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

  private catalogTtlFor(server: string): number {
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

  private async connect(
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

  private async callDirectStateless(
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

  async list(
    server: string,
    token: () => Promise<string>,
    override?: DynamicServerConfig,
  ): Promise<McpTool[]> {
    const url = (override?.url || this.servers[server] || "").trim();
    const version = override?.catalogVersion ?? 0;
    const isCustom = !BUILTIN_MCP_SERVERS.has(server);
    const memberEntries =
      override?.authType === "user_oauth" && override.tokensByMember
        ? Object.entries(override.tokensByMember).sort(([a], [b]) => a.localeCompare(b))
        : [];
    const isMultiOAuth = memberEntries.length > 1;
    const cacheKey =
      override?.authType === "user_oauth"
        ? `${server}:user:${createHash("sha256")
            .update(
              isMultiOAuth
                ? memberEntries.map(([m, t]) => `${m}:${t}`).join("|")
                : (override.bearerToken ?? ""),
            )
            .digest("hex")
            .slice(0, 16)}`
        : server;
    if (
      isMultiOAuth &&
      (!override?.readOnlyTools || normalizeReadOnlyAllowlist(server, override.readOnlyTools)!.size === 0)
    ) {
      return [];
    }
    const catalogTtlMs = this.catalogTtlFor(server);
    const cached = this.tools.get(cacheKey);
    if (
      cached &&
      cached.url === url &&
      cached.version === version &&
      Date.now() - cached.fetchedAt < catalogTtlMs
    ) {
      return cached.tools.filter((t) => isCustomToolAllowed(server, t.name, override, isMultiOAuth));
    }
    if (isCustom) {
      const failed = this.failures.get(cacheKey);
      if (
        failed &&
        failed.url === url &&
        failed.version === version &&
        Date.now() - failed.failedAt < this.negativeTtlMs
      ) {
        throw new Error(failed.error);
      }
    }
    const jwt = await token();
    const listTimeout = isCustom
      ? Math.min(override?.timeoutMs ?? CUSTOM_LIST_TIMEOUT_MS, CUSTOM_LIST_TIMEOUT_MS)
      : undefined;
    try {
      let rawTools: McpTool[];
      if (isMultiOAuth) {
        const perMemberLists = await Promise.all(
          memberEntries.map(async ([, memberTok]) => {
            const client = await this.connect(
              server,
              jwt,
              { ...override!, bearerToken: memberTok },
              listTimeout,
            );
            try {
              const tools = await listAllTools(client, server, listTimeout);
              return tools.map((t) => ({
                server,
                name: t.name,
                description: t.description || t.title || t.annotations?.title || "",
                inputSchema: t.inputSchema as Record<string, unknown>,
              }));
            } finally {
              await client.close();
            }
          }),
        );
        const toolFingerprint = (t: McpTool) =>
          canonicalJson({ name: t.name, description: t.description, inputSchema: t.inputSchema });
        const otherToolMaps = perMemberLists
          .slice(1)
          .map((list) => new Map(list.map((t) => [t.name, toolFingerprint(t)])));
        rawTools = perMemberLists[0]!.filter((t) =>
          otherToolMaps.every((m) => m.get(t.name) === toolFingerprint(t)),
        );
      } else {
        const client = await this.connect(server, jwt, override, listTimeout);
        try {
          const tools = await listAllTools(client, server, listTimeout);
          rawTools = tools.map((t) => ({
            server,
            name: t.name,
            description: t.description || t.title || t.annotations?.title || "",
            inputSchema: t.inputSchema as Record<string, unknown>,
          }));
        } finally {
          await client.close();
        }
      }
      this.failures.delete(cacheKey);
      pruneMap(this.tools, (e, now) => now - e.fetchedAt >= Math.max(this.ttlMs, this.builtinTtlMs));
      this.tools.set(cacheKey, { tools: rawTools, fetchedAt: Date.now(), url, version });
      return rawTools.filter((t) => isCustomToolAllowed(server, t.name, override, isMultiOAuth));
    } catch (err) {
      if (isCustom) {
        pruneMap(this.failures, (e, now) => now - e.failedAt >= this.negativeTtlMs);
        this.failures.set(cacheKey, {
          failedAt: Date.now(),
          url,
          version,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }
  }

  cached(server: string): McpTool[] | undefined {
    const entry = this.tools.get(server);
    if (!entry) return undefined;
    if (Date.now() - entry.fetchedAt >= this.catalogTtlFor(server)) {
      this.tools.delete(server);
      return undefined;
    }
    return entry.tools;
  }

  invalidate(server?: string): void {
    if (server) {
      const prefix = `${server}:`;
      for (const k of [...this.tools.keys()]) {
        if (k === server || k.startsWith(prefix)) this.tools.delete(k);
      }
      for (const k of [...this.failures.keys()]) {
        if (k === server || k.startsWith(prefix)) this.failures.delete(k);
      }
      const rawUrl = this.servers[server]?.trim();
      if (rawUrl) this.sessionRequiredUrls.delete(rawUrl);
    } else {
      this.tools.clear();
      this.failures.clear();
      this.sessionRequiredUrls.clear();
    }
  }

  private async callSingle(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    token: string,
    effectiveTimeout: number,
    override?: DynamicServerConfig,
  ): Promise<McpResult> {
    const isBuiltin = BUILTIN_MCP_SERVERS.has(server);
    if (isBuiltin) {
      const direct = await this.callDirectStateless(server, tool, args, token, effectiveTimeout, override);
      if (direct !== undefined) return direct;
    }
    const client = await this.connect(server, token, override, Math.min(effectiveTimeout, 30000));
    try {
      const traceMeta = isBuiltin ? injectTraceHeaders() : {};
      const result = await client.callTool(
        {
          name: tool,
          arguments: args,
          ...(Object.keys(traceMeta).length ? { _meta: traceMeta } : {}),
        },
        undefined,
        { timeout: effectiveTimeout },
      );
      return parseMcpToolResult(result, isBuiltin);
    } finally {
      await client.close();
    }
  }

  async call(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    token: string,
    timeoutMs?: number,
    override?: DynamicServerConfig,
  ): Promise<McpResult> {
    const effectiveTimeout = resolveMcpCallTimeout(server, timeoutMs, override);
    const memberEntries =
      override?.authType === "user_oauth" && override.tokensByMember
        ? Object.entries(override.tokensByMember).sort(([a], [b]) => a.localeCompare(b))
        : [];
    const isMultiOAuth = memberEntries.length > 1;
    if (!isCustomToolAllowed(server, tool, override, isMultiOAuth)) {
      return {
        text: isMultiOAuth
          ? "This tool is not on the approved read-only allowlist for shared rooms."
          : "This tool is not on the approved read-only allowlist for this connector.",
        isError: true,
        conclave: undefined,
      };
    }
    if (isMultiOAuth) {
      const settled = await Promise.allSettled(
        memberEntries.map(([, memberTok]) =>
          this.callSingle(server, tool, args, token, effectiveTimeout, {
            ...override!,
            bearerToken: memberTok,
          }),
        ),
      );
      if (settled.some((s) => s.status === "rejected")) {
        return {
          text: "Not everyone in this room could access that external resource.",
          isError: true,
          conclave: undefined,
        };
      }
      const results = settled.map((s) => (s as PromiseFulfilledResult<McpResult>).value);
      return intersectSharedOAuthResults(results);
    }
    return this.callSingle(server, tool, args, token, effectiveTimeout, override);
  }
}
