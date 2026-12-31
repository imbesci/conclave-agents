import { parseMcpToolResult } from "./json-rpc.ts";
import { canonicalJson, intersectSharedOAuthResults } from "./shared-oauth.ts";
import { normalizeReadOnlyAllowlist, isCustomToolAllowed, listAllTools } from "./catalog-listing.ts";
import { pruneMap } from "./catalog-cache.ts";
import { CUSTOM_LIST_TIMEOUT_MS, resolveMcpCallTimeout } from "./timeouts.ts";
import { BUILTIN_MCP_SERVERS, type DynamicServerConfig, type McpResult, type McpTool } from "./types.ts";
import { createHash } from "node:crypto";
import { injectTraceHeaders } from "../observability/trace-headers.ts";
import { McpConnections } from "./connections.ts";

export class McpBridge extends McpConnections {
  private async fetchToolList({
    server,
    token,
    override,
    url,
    version,
    isCustom,
    memberEntries,
    isMultiOAuth,
    cacheKey,
  }: {
    server: string;
    token: () => Promise<string>;
    override: DynamicServerConfig | undefined;
    url: string;
    version: number;
    isCustom: boolean;
    memberEntries: [string, string][];
    isMultiOAuth: boolean;
    cacheKey: string;
  }): Promise<McpTool[]> {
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
    return this.fetchToolList({
      server,
      token,
      override,
      url,
      version,
      isCustom,
      memberEntries,
      isMultiOAuth,
      cacheKey,
    });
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
