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

import { createLogger, currentTraceHeaders, injectTraceHeaders } from "./observability.ts";

const mcpLog = createLogger("conclave.harness.mcp");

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
  accessMode?: "read_only" | "read_write";
  /** Admin-approved read tool allowlist (required for multi-member shared OAuth; enforced on read_only connectors). */
  readOnlyTools?: string[];
  bearerToken?: string;
  /** Per-member OAuth tokens for multi-member private rooms; every call runs across all members and intersects. */
  tokensByMember?: Record<string, string>;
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

export type McpImageContent = {
  type: "image";
  data: string;
  mimeType: "image/png" | "image/jpeg";
};

export type McpResult = {
  text: string;
  images?: McpImageContent[];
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
const DEFAULT_BUILTIN_CATALOG_TTL_MS = Number(
  process.env.CONCLAVE_MCP_BUILTIN_CATALOG_TTL_MS ??
    process.env.CONCLAVE_MCP_CATALOG_TTL_MS ??
    300_000,
);
const DEFAULT_NEGATIVE_TTL_MS = Number(process.env.CONCLAVE_MCP_NEGATIVE_TTL_MS ?? 30_000);
const DEFAULT_SESSION_REQUIRED_TTL_MS = Number(
  process.env.CONCLAVE_MCP_SESSION_REQUIRED_TTL_MS ?? 5 * 60_000,
);
const CUSTOM_LIST_TIMEOUT_MS = 8_000;
const MAX_CACHE_ENTRIES = 256;
const MCP_STATELESS_PROTOCOL_VERSION = "2025-03-26";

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
  mcpLog.warn(`conclave-harness: ${server} lists more than ${MAX_SERVER_TOOLS} tools or ${MAX_LIST_PAGES} pages; the rest are left out`, {
    event: "mcp.tools_truncated",
    fields: { server },
  });
  return tools.slice(0, MAX_SERVER_TOOLS);
}

const SHARED_OAUTH_LIST_KEYS = new Set([
  "items",
  "results",
  "records",
  "data",
  "notes",
  "events",
  "messages",
  "files",
  "values",
  "entries",
]);
const SHARED_OAUTH_ID_KEYS = ["id", "_id", "uri", "key", "record_id", "item_id"];

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function itemKey(item: unknown): string | null {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  for (const k of SHARED_OAUTH_ID_KEYS) {
    const v = rec[k];
    if (typeof v === "string" || typeof v === "number") return `${k}:${String(v)}`;
  }
  return null;
}

function intersectArray(arrays: unknown[][]): unknown[] | null {
  if (arrays.length === 0) return [];
  const first = arrays[0]!;
  // Objects with stable IDs: keep items present in EVERY member's response with identical canonical content.
  const firstKeys = first.map(itemKey);
  if (first.length === 0 || firstKeys.every((k) => k !== null)) {
    const memberMaps = arrays.slice(1).map((arr) => {
      const m = new Map<string, string>();
      for (const el of arr) {
        const k = itemKey(el);
        if (k === null) return null;
        m.set(k, canonicalJson(el));
      }
      return m;
    });
    if (memberMaps.some((m) => m === null)) return null;
    const kept: unknown[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < first.length; i++) {
      const k = firstKeys[i]!;
      if (seen.has(k)) continue;
      const canon = canonicalJson(first[i]);
      if (memberMaps.every((m) => m!.get(k) === canon)) {
        seen.add(k);
        kept.push(first[i]);
      }
    }
    return kept;
  }
  // Primitive arrays: exact canonical intersection preserving order.
  if (arrays.every((arr) => arr.every((el) => el === null || typeof el !== "object"))) {
    const otherSets = arrays.slice(1).map((arr) => new Set(arr.map(canonicalJson)));
    const seen = new Set<string>();
    const kept: unknown[] = [];
    for (const el of first) {
      const c = canonicalJson(el);
      if (!seen.has(c) && otherSets.every((s) => s.has(c))) {
        seen.add(c);
        kept.push(el);
      }
    }
    return kept;
  }
  return null;
}

const SHARED_OAUTH_STRIP_META_KEYS = new Set([
  "count",
  "total",
  "total_count",
  "totalCount",
  "size",
  "length",
  "num_results",
  "numResults",
  "next_cursor",
  "nextCursor",
  "cursor",
  "page_token",
  "next_page_token",
  "pageToken",
  "nextPageToken",
  "has_more",
  "hasMore",
  "offset",
]);

function normalizeReadOnlyAllowlist(server: string, raw?: string[]): Set<string> | null {
  if (raw === undefined) return null;
  const out = new Set<string>();
  const prefix = `${server}.`;
  for (const item of raw) {
    const clean = item.trim();
    if (!clean || clean === "*" || clean.includes("*")) continue;
    if (clean.startsWith(prefix)) {
      out.add(clean.slice(prefix.length));
    } else if (!clean.includes(".")) {
      out.add(clean);
    }
  }
  return out;
}

/** Fail-closed check enforcing admin read-only allowlists on shared OAuth and custom read_only connectors (P2-C1, P2-N3). */
export function isCustomToolAllowed(
  server: string,
  toolName: string,
  override: DynamicServerConfig | undefined,
  isMultiOAuth: boolean,
): boolean {
  if (BUILTIN_MCP_SERVERS.has(server)) return true;
  const allowlist = normalizeReadOnlyAllowlist(server, override?.readOnlyTools);
  if (isMultiOAuth) {
    // Multi-member OAuth ALWAYS requires an explicit, non-empty admin allowlist; never trust server readOnlyHint.
    if (!allowlist || allowlist.size === 0) return false;
    return allowlist.has(toolName);
  }
  // For non-shared read_only connectors (bearer_secret, broker_jwt, none, personal OAuth), an empty allowlist
  // matches broker-svc ("no extra per-tool filter"); when populated, only listed tools are allowed (P2-N3).
  if (override?.accessMode === "read_only" && allowlist !== null && allowlist.size > 0) {
    return allowlist.has(toolName);
  }
  return true;
}

/** Fail-closed intersection of per-member OAuth tool results for multi-member private rooms. */
export function intersectSharedOAuthResults(results: McpResult[]): McpResult {
  if (results.length === 0) {
    return { text: "Not everyone in this room could access that external resource.", isError: true, conclave: undefined };
  }
  if (results.length === 1) return results[0]!;
  if (results.some((r) => r.isError)) {
    return { text: "Not everyone in this room could access that external resource.", isError: true, conclave: undefined };
  }
  const texts = results.map((r) => r.text);
  if (texts.every((t) => t === texts[0])) {
    return { ...results[0]!, conclave: undefined };
  }
  let parsed: unknown[];
  try {
    parsed = texts.map((t) => JSON.parse(t));
  } catch {
    return {
      text: "This external resource returned different results for members of this room and cannot be shown in a shared room.",
      isError: true,
      conclave: undefined,
    };
  }
  if (parsed.every((v) => Array.isArray(v))) {
    const intersected = intersectArray(parsed as unknown[][]);
    if (intersected !== null) {
      return { text: JSON.stringify(intersected), isError: false, conclave: undefined };
    }
  } else if (parsed.every((v) => v !== null && typeof v === "object" && !Array.isArray(v))) {
    const objs = parsed as Record<string, unknown>[];
    const first = objs[0]!;
    const listKeys = Object.keys(first).filter((k) => SHARED_OAUTH_LIST_KEYS.has(k) && Array.isArray(first[k]));
    if (listKeys.length === 1) {
      const lk = listKeys[0]!;
      if (objs.every((o) => Array.isArray(o[lk]))) {
        const intersected = intersectArray(objs.map((o) => o[lk] as unknown[]));
        const metaMatches = objs.slice(1).every((o) => {
          const k1 = Object.keys(first).filter((k) => k !== lk && !SHARED_OAUTH_STRIP_META_KEYS.has(k)).sort();
          const k2 = Object.keys(o).filter((k) => k !== lk && !SHARED_OAUTH_STRIP_META_KEYS.has(k)).sort();
          if (k1.length !== k2.length || k1.some((k, i) => k !== k2[i])) return false;
          return k1.every((k) => canonicalJson(first[k]) === canonicalJson(o[k]));
        });
        if (intersected !== null && metaMatches) {
          // Strip member-0 pagination cursors and totals (numeric or non-numeric) to prevent metadata leaks (P2-M10).
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(first)) {
            if (k === lk || SHARED_OAUTH_STRIP_META_KEYS.has(k)) continue;
            out[k] = v;
          }
          out[lk] = intersected;
          out._shared_room_intersection = true;
          out._shared_room_notice =
            "Filtered to items identically visible to all room members; pagination cursors and totals were omitted.";
          return { text: JSON.stringify(out), isError: false, conclave: undefined };
        }
      }
    }
  }
  return {
    text: "This external resource returned different results for members of this room and cannot be shown in a shared room.",
    isError: true,
    conclave: undefined,
  };
}

function parseMcpToolResult(
  result: {
    content?: unknown;
    isError?: unknown;
    _meta?: unknown;
  },
  isBuiltin: boolean,
): McpResult {
  const content = (Array.isArray(result.content) ? result.content : []) as {
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }[];
  const images: McpImageContent[] = [];
  let imageB64Bytes = 0;
  const textParts: string[] = [];
  for (const c of content) {
    if (c.type === "text") {
      textParts.push(c.text ?? "");
    } else if (
      isBuiltin &&
      c.type === "image" &&
      (c.mimeType === "image/png" || c.mimeType === "image/jpeg") &&
      typeof c.data === "string" &&
      c.data.length > 0 &&
      c.data.length <= 500_000 &&
      images.length < 8 &&
      imageB64Bytes + c.data.length <= 3_000_000
    ) {
      images.push({ type: "image", data: c.data, mimeType: c.mimeType });
      imageB64Bytes += c.data.length;
    } else {
      textParts.push(`[${c.type}]`);
    }
  }
  const text = textParts.join("\n");
  // Never trust _meta.conclave from non-builtin external MCP servers (P2-M3).
  const meta = isBuiltin
    ? ((result._meta as Record<string, unknown> | undefined)?.conclave as ConclaveMeta | undefined)
    : undefined;
  return {
    text,
    ...(images.length ? { images } : {}),
    isError: Boolean(result.isError),
    conclave: meta,
  };
}

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: string | number | null;
  result?: { content?: unknown; isError?: unknown; _meta?: unknown };
  error?: { code?: number; message?: string; data?: unknown };
};

function parseSseJsonRpc(raw: string, expectedId: number): JsonRpcResponse | undefined {
  let fallback: JsonRpcResponse | undefined;
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (!dataLines.length) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload) continue;
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
        if (parsed.id === expectedId) return parsed;
        fallback ??= parsed;
      }
    } catch {
      // Ignore non-JSON SSE keepalive/event frames.
    }
  }
  return fallback;
}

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
    this.builtinTtlMs =
      opts?.builtinCatalogTtlMs ?? opts?.catalogTtlMs ?? DEFAULT_BUILTIN_CATALOG_TTL_MS;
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
    const { parsedUrl, headers, isBuiltin: isBuiltinServer } = this.resolveRequestTarget(
      server,
      token,
      override,
    );
    const noRedirectFetch: typeof fetch = async (input, init) => {
      const mergedSignal =
        connectTimeoutMs && !init?.signal
          ? AbortSignal.timeout(connectTimeoutMs)
          : init?.signal;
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

  /**
   * Direct stateless JSON-RPC `tools/call` fast path: 1 HTTP POST instead of 4 requests
   * (`initialize`, `notifications/initialized`, spurious `GET /mcp` SSE probe, `tools/call`).
   * Returns `undefined` ONLY when the server rejected the call pre-execution because it requires a session
   * or protocol handshake, allowing transparent fallback to the full SDK transport.
   */
  private async callDirectStateless(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    token: string,
    effectiveTimeout: number,
    override?: DynamicServerConfig,
  ): Promise<McpResult | undefined> {
    const { rawUrl, parsedUrl, headers, isBuiltin } = this.resolveRequestTarget(
      server,
      token,
      override,
    );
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

    // Once the server returned 2xx, NEVER fall back to the SDK transport (the tool call may have already executed
    // side effects); always parse or throw a clear error.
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

  /** Tool declarations for a server. Listing still invokes `token()` so broker policy is checked first. */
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
    // Isolate per-user OAuth catalog & negative-failure caches by a one-way digest of the user token(s)
    // so one user's 401 or per-user tool catalog can never poison another user's run.
    // Policy filtering (accessMode + readOnlyTools) is applied after lookup so policy tightening takes effect immediately.
    const cacheKey =
      override?.authType === "user_oauth"
        ? `${server}:user:${createHash("sha256")
            .update(isMultiOAuth ? memberEntries.map(([m, t]) => `${m}:${t}`).join("|") : (override.bearerToken ?? ""))
            .digest("hex")
            .slice(0, 16)}`
        : server;
    // Fail closed immediately without even contacting external servers if multi-member OAuth lacks an admin allowlist.
    if (isMultiOAuth && (!override?.readOnlyTools || normalizeReadOnlyAllowlist(server, override.readOnlyTools)!.size === 0)) {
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
            const client = await this.connect(server, jwt, { ...override!, bearerToken: memberTok }, listTimeout);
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
        // Require identical canonical (name, description, inputSchema) across ALL room members (P2-M10).
        const toolFingerprint = (t: McpTool) =>
          canonicalJson({ name: t.name, description: t.description, inputSchema: t.inputSchema });
        const otherToolMaps = perMemberLists.slice(1).map(
          (list) => new Map(list.map((t) => [t.name, toolFingerprint(t)])),
        );
        rawTools = perMemberLists[0]!.filter(
          (t) => otherToolMaps.every((m) => m.get(t.name) === toolFingerprint(t)),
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
      const direct = await this.callDirectStateless(
        server,
        tool,
        args,
        token,
        effectiveTimeout,
        override,
      );
      if (direct !== undefined) return direct;
    }
    const client = await this.connect(server, token, override, Math.min(effectiveTimeout, 30_000));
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
    // Enforce admin read-only allowlists BEFORE contacting any external server or member token (P2-C1).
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
      // Use allSettled with one generic error so a single member's thrown error can never leak into logs/context (P2-H7).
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
