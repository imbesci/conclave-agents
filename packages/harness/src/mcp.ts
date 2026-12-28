/**
 * The MCP side of the bridge: one short connection per call, carrying a token minted for that call (or a stored
 * write-only bearer secret for external third-party MCP servers after broker authorization succeeds).
 *
 * Connections are never pooled across calls. Tool lists are cached per server with a short TTL and keyed on URL and
 * `catalogVersion` so remote connector edits/refreshes take effect immediately without restarting workers.
 */
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const BUILTIN_MCP_SERVERS = new Set([
  "store1",
  "docs",
  "crm",
  "actions",
  "sandbox",
]);

export type McpTool = {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type DynamicServerConfig = {
  url: string;
  timeoutMs?: number;
  authType?: "broker_jwt" | "bearer_secret" | "user_oauth" | "none";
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

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254",
  "fd00:ec2::254",
]);
const OBFUSCATED_IPV4_PART = /^(?:0x[0-9a-f]+|0[0-7]+|[0-9]+)$/i;

/** Reject cloud metadata, link-local, obfuscated numeric/hex IPs, embedded credentials, and non-HTTP schemes (F6). */
export function assertSafeConnectorUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`connector URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("connector URL must not contain embedded credentials");
  }
  if (parsed.hash) {
    throw new Error("connector URL must not contain a fragment");
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (!host) throw new Error("connector URL must include a hostname");
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error(`connector host ${host} is blocked`);
  }
  if (
    host === "0.0.0.0" ||
    host === "::" ||
    host.startsWith("169.254.") ||
    host.startsWith("fe80:") ||
    host.includes("::ffff:169.254.")
  ) {
    throw new Error(`connector address ${host} is blocked`);
  }
  const parts = host.split(".");
  if (parts.length >= 1 && parts.length <= 4 && parts.every((p) => OBFUSCATED_IPV4_PART.test(p))) {
    // Only allow canonical dotted-quad decimal IPv4 (no decimal-int, hex, or leading-zero octal forms).
    const canonical =
      parts.length === 4 &&
      parts.every((p) => /^(?:0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255);
    if (!canonical) {
      throw new Error(`connector host ${host} uses non-canonical IP notation`);
    }
  }
  return parsed;
}

/** Compute the effective timeout for an MCP tool call; built-in servers never drop below their default (F1). */
export function resolveMcpCallTimeout(
  server: string,
  timeoutMs?: number,
  override?: DynamicServerConfig,
): number {
  const defaultTimeout = server === "sandbox" ? 960_000 : 120_000;
  const envTimeout = Number(process.env.CONCLAVE_MCP_TIMEOUT_MS || "0");
  const baseDefault = envTimeout > 0 ? envTimeout : defaultTimeout;
  if (timeoutMs !== undefined) return timeoutMs;
  if (override?.timeoutMs) {
    return BUILTIN_MCP_SERVERS.has(server)
      ? Math.max(baseDefault, override.timeoutMs)
      : override.timeoutMs;
  }
  return baseDefault;
}

type CacheEntry = {
  tools: McpTool[];
  fetchedAt: number;
  url: string;
  version: number;
};

type FailureEntry = {
  failedAt: number;
  url: string;
  version: number;
  error: string;
};

const DEFAULT_CATALOG_TTL_MS = Number(process.env.CONCLAVE_MCP_CATALOG_TTL_MS ?? 60_000);
const DEFAULT_NEGATIVE_TTL_MS = Number(process.env.CONCLAVE_MCP_NEGATIVE_TTL_MS ?? 30_000);
const CUSTOM_LIST_TIMEOUT_MS = 8_000;
const MAX_CACHE_ENTRIES = 256;

function pruneMap<T>(
  map: Map<string, T>,
  isExpired: (entry: T, now: number) => boolean,
  maxSize = MAX_CACHE_ENTRIES,
): void {
  const now = Date.now();
  for (const [k, v] of map) {
    if (isExpired(v, now)) map.delete(k);
  }
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Most tools taken from one server, and most pages asked for. */
const MAX_SERVER_TOOLS = 500;
const MAX_LIST_PAGES = 50;

/** Every tool a server has: it may list them in pages. `timeoutMs` is for all pages together. */
async function listAllTools(client: Client, server: string, timeoutMs?: number) {
  type Tools = Awaited<ReturnType<Client["listTools"]>>["tools"];
  const tools: Tools = [];
  const deadline = timeoutMs ? Date.now() + timeoutMs : undefined;
  const asked = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES && tools.length < MAX_SERVER_TOOLS; page++) {
    const left = deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
    const res = await client.listTools(cursor ? { cursor } : undefined, left ? { timeout: left } : undefined);
    tools.push(...res.tools);
    cursor = res.nextCursor;
    if (!cursor || asked.has(cursor)) return tools.slice(0, MAX_SERVER_TOOLS);
    asked.add(cursor);
  }
  console.warn(`conclave-harness: ${server} lists more than ${MAX_SERVER_TOOLS} tools or ${MAX_LIST_PAGES} pages; the rest are left out`);
  return tools.slice(0, MAX_SERVER_TOOLS);
}

export class McpBridge {
  readonly servers: Record<string, string>;
  private readonly tools = new Map<string, CacheEntry>();
  private readonly failures = new Map<string, FailureEntry>();
  private readonly ttlMs: number;
  private readonly negativeTtlMs: number;

  constructor(
    servers?: Record<string, string>,
    opts?: { catalogTtlMs?: number; negativeTtlMs?: number },
  ) {
    this.servers =
      servers ??
      parseServers(
        process.env.CONCLAVE_MCP_SERVERS ??
          "store1=http://localhost:8201/mcp,docs=http://localhost:8202/mcp,crm=http://localhost:8203/mcp," +
            "actions=http://localhost:8204/mcp,sandbox=http://localhost:8301/mcp",
      );
    this.ttlMs = opts?.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS;
    this.negativeTtlMs = opts?.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS;
  }

  private async connect(
    server: string,
    token: string | undefined,
    override?: DynamicServerConfig,
    connectTimeoutMs?: number,
  ): Promise<Client> {
    const rawUrl = (override?.url || this.servers[server] || "").trim();
    if (!rawUrl) throw new Error(`no MCP server configured for ${server}`);
    const parsedUrl = BUILTIN_MCP_SERVERS.has(server)
      ? new URL(rawUrl)
      : assertSafeConnectorUrl(rawUrl);
    const authType = override?.authType ?? (BUILTIN_MCP_SERVERS.has(server) ? "broker_jwt" : "none");
    const headers: Record<string, string> = {};
    if (authType === "bearer_secret" || authType === "user_oauth") {
      if (!override?.bearerToken) {
        throw new Error(`connector ${server} uses ${authType} authentication but no token is available`);
      }
      headers.authorization = `Bearer ${override.bearerToken}`;
    } else if (authType === "broker_jwt" && token) {
      headers.authorization = `Bearer ${token}`;
    }
    const noRedirectFetch: typeof fetch = async (input, init) => {
      const mergedSignal =
        connectTimeoutMs && !init?.signal
          ? AbortSignal.timeout(connectTimeoutMs)
          : init?.signal;
      return fetch(input, {
        ...init,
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

  /** Tool declarations for a server. Listing still invokes `token()` so broker policy is checked first. */
  async list(
    server: string,
    token: () => Promise<string>,
    override?: DynamicServerConfig,
  ): Promise<McpTool[]> {
    const url = (override?.url || this.servers[server] || "").trim();
    const version = override?.catalogVersion ?? 0;
    const isCustom = !BUILTIN_MCP_SERVERS.has(server);
    // Isolate per-user OAuth catalog & negative-failure caches by a one-way digest of the user's token
    // so one user's 401 or per-user tool catalog can never poison another user's run.
    const cacheKey =
      override?.authType === "user_oauth"
        ? `${server}:user:${createHash("sha256").update(override.bearerToken ?? "").digest("hex").slice(0, 16)}`
        : server;
    const cached = this.tools.get(cacheKey);
    if (
      cached &&
      cached.url === url &&
      cached.version === version &&
      Date.now() - cached.fetchedAt < this.ttlMs
    ) {
      return cached.tools;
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
      const client = await this.connect(server, jwt, override, listTimeout);
      try {
        const tools = await listAllTools(client, server, listTimeout);
        const out = tools.map((t) => ({
          server,
          name: t.name,
          description: t.description || t.title || t.annotations?.title || "",
          inputSchema: t.inputSchema as Record<string, unknown>,
        }));
        this.failures.delete(cacheKey);
        pruneMap(this.tools, (e, now) => now - e.fetchedAt >= this.ttlMs);
        this.tools.set(cacheKey, { tools: out, fetchedAt: Date.now(), url, version });
        return out;
      } finally {
        await client.close();
      }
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
    if (Date.now() - entry.fetchedAt >= this.ttlMs) {
      this.tools.delete(server);
      return undefined;
    }
    return entry.tools;
  }

  invalidate(server?: string): void {
    if (server) {
      const userPrefix = `${server}:user:`;
      for (const k of [...this.tools.keys()]) {
        if (k === server || k.startsWith(userPrefix)) this.tools.delete(k);
      }
      for (const k of [...this.failures.keys()]) {
        if (k === server || k.startsWith(userPrefix)) this.failures.delete(k);
      }
    } else {
      this.tools.clear();
      this.failures.clear();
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
    const client = await this.connect(server, token, override, Math.min(effectiveTimeout, 30_000));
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
